import 'dotenv/config';
import http from 'http';
import net from 'net';
import type { Duplex } from 'stream';
import express from 'express';
import type { Request, Response } from 'express';
import httpProxy from 'http-proxy';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { createRequire } from 'module';
import { promisify } from 'util';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

const execFileAsync = promisify(execFile);
const requireFromServer = createRequire(import.meta.url);

function resolveExecutableBinary(
  envVarName: string,
  systemCandidates: string[],
  resolveBundled: () => string | null,
  fallbackName: string
): { binPath: string; isBundledStatic: boolean } {
  const envVal = (process.env[envVarName] || '').trim();
  if (envVal && fs.existsSync(envVal)) {
    return { binPath: envVal, isBundledStatic: false };
  }
  for (const candidate of systemCandidates) {
    if (fs.existsSync(candidate)) {
      return { binPath: candidate, isBundledStatic: false };
    }
  }
  try {
    const bundled = resolveBundled();
    if (bundled && fs.existsSync(bundled)) {
      try {
        fs.chmodSync(bundled, 0o755);
      } catch {
        // Ignore chmod errors on read-only mounts
      }
      return { binPath: bundled, isBundledStatic: true };
    }
  } catch {
    // Ignore optional bundled lookup failure
  }
  return { binPath: fallbackName, isBundledStatic: false };
}

const resolvedFfmpeg = resolveExecutableBinary(
  'FFMPEG_PATH',
  ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/bin/ffmpeg'],
  () => {
    try {
      const pkgPath = requireFromServer.resolve('@ffmpeg-installer/linux-x64/package.json');
      const candidate = path.join(path.dirname(pkgPath), 'ffmpeg');
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // Optional bundled linux-x64 binary not installed
    }
    return null;
  },
  'ffmpeg'
);

const resolvedFfprobe = resolveExecutableBinary(
  'FFPROBE_PATH',
  ['/usr/bin/ffprobe', '/usr/local/bin/ffprobe', '/bin/ffprobe'],
  () => null,
  ''
);

const FFMPEG_BIN = resolvedFfmpeg.binPath;
const FFPROBE_BIN = resolvedFfprobe.binPath || null;
const FFMPEG_SUPPORTS_DRAWTEXT = !resolvedFfmpeg.isBundledStatic;

async function probeMediaViaFfmpeg(filePath: string): Promise<{
  durationSec: number;
  hasAudio: boolean;
  width: number;
  height: number;
}> {
  const stderrText = await new Promise<string>((resolve) => {
    execFile(
      FFMPEG_BIN,
      ['-hide_banner', '-i', filePath],
      { timeout: 15000, maxBuffer: 2 * 1024 * 1024 },
      (_err, stdout, stderr) => {
        resolve(`${stderr || ''}\n${stdout || ''}`);
      }
    );
  });

  let durationSec = 0;
  const durMatch = stderrText.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (durMatch) {
    const hrs = Number.parseFloat(durMatch[1]) || 0;
    const mins = Number.parseFloat(durMatch[2]) || 0;
    const secs = Number.parseFloat(durMatch[3]) || 0;
    const total = hrs * 3600 + mins * 60 + secs;
    if (Number.isFinite(total) && total > 0) {
      durationSec = Number(total.toFixed(2));
    }
  }

  let width = 0;
  let height = 0;
  const videoLineMatch = stderrText.match(/Stream\s+#\d+:\d+[^\n]*Video:[^\n]*/);
  if (videoLineMatch) {
    const dimMatch = videoLineMatch[0].match(/,\s*(\d{2,5})x(\d{2,5})(?=[\s,[]|$)/);
    if (dimMatch) {
      width = Number.parseInt(dimMatch[1], 10) || 0;
      height = Number.parseInt(dimMatch[2], 10) || 0;
    }
  }

  const hasAudio = /Stream\s+#\d+:\d+[^\n]*Audio:/.test(stderrText);
  return { durationSec, hasAudio, width, height };
}

const SAFE_VIDEO_FILE_KEY_REGEX =
  /^(vid_[0-9]+|proj_[0-9]+_clip_[0-9]+(?:_v[0-9]+)?|proj_[0-9]+_final(?:_v[0-9]+)?|edit_tmp_[0-9]+)$/;
const FFMPEG_CAPTION_FONT =
  [
    '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
    '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  ].find((p) => fs.existsSync(p)) || '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const GENERATED_VIDEOS_DIR = path.resolve(os.tmpdir(), 'hhh_studio_videos');

if (!fs.existsSync(GENERATED_VIDEOS_DIR)) {
  fs.mkdirSync(GENERATED_VIDEOS_DIR, { recursive: true });
}

interface FirebaseAppletConfig {
  projectId: string;
  apiKey: string;
  firestoreDatabaseId?: string;
}

const firebaseConfigPath = path.resolve(__dirname, 'firebase-applet-config.json');
const firebaseConfig: FirebaseAppletConfig = JSON.parse(
  fs.readFileSync(firebaseConfigPath, 'utf8')
);

function getSanitizedGeminiApiKey(): string {
  const raw = (process.env.GEMINI_API_KEY || '').trim().replace(/^["']|["']$/g, '');
  if (!raw || raw === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please select a valid Gemini API key in Settings > Secrets.'
    );
  }
  return raw;
}

function getGenAIClient(apiVersion?: 'v1' | 'v1beta'): GoogleGenAI {
  const apiKey = getSanitizedGeminiApiKey();
  return new GoogleGenAI({
    apiKey,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

// Dedicated module-scope v1beta audio client for gemini-3.5-transcribe verbatim speech verification.
let cachedAudioAiKey = '';
let cachedAudioAiClient: GoogleGenAI | null = null;
function getAudioTranscriptionClient(): GoogleGenAI {
  const apiKey = getSanitizedGeminiApiKey();
  if (!cachedAudioAiClient || cachedAudioAiKey !== apiKey) {
    cachedAudioAiKey = apiKey;
    cachedAudioAiClient = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedAudioAiClient;
}

function formatGeminiRouteError(err: unknown, fallback: string): { status: number; message: string } {
  const rawMsg = err instanceof Error ? err.message : fallback;
  if (rawMsg.startsWith('AUTH_')) return { status: 401, message: rawMsg };
  if (rawMsg.startsWith('ACCESS_')) return { status: 403, message: rawMsg };

  if (
    rawMsg.includes('ACCESS_TOKEN_TYPE_UNSUPPORTED') ||
    rawMsg.includes('API key not valid') ||
    rawMsg.includes('API_KEY_INVALID') ||
    rawMsg.includes('UNAUTHENTICATED')
  ) {
    return {
      status: 401,
      message:
        'Google rejected the attached GEMINI_API_KEY (401 UNAUTHENTICATED / ACCESS_TOKEN_TYPE_UNSUPPORTED). Confirm that the Generative Language API is enabled on project gen-lang-client-0952669672, that the key is a Gemini Developer API key (not a Vertex AI Express or restricted key), and select an active key in Settings > Secrets.',
    };
  }

  if (rawMsg.includes('"code":402') || rawMsg.includes('prepayment credits are depleted')) {
    return {
      status: 402,
      message:
        'Prepayment credits are depleted on the currently attached Gemini API project. Select a funded project key in Settings > Secrets or top up Prepay billing at https://ai.studio/projects.',
    };
  }

  if (rawMsg.includes('403') || rawMsg.includes('PERMISSION_DENIED')) {
    return {
      status: 403,
      message:
        'Gemini API permission denied (403). Verify that your billing-enabled API key in Settings > Secrets has Generative Language API access.',
    };
  }

  if (rawMsg.includes('429') || rawMsg.includes('RESOURCE_EXHAUSTED')) {
    return {
      status: 429,
      message:
        'Gemini API quota reached (429). Verify billing and quota on your selected project in Settings > Secrets.',
    };
  }

  return { status: 500, message: rawMsg };
}

function emailToMemberId(email: string): string {
  return email
    .trim()
    .toLowerCase()
    .replace(/@/g, '_at_')
    .replace(/\./g, '_dot_')
    .replace(/\+/g, '_plus_');
}

const STUDIO_OWNER_EMAIL = 'hinduheritagehall@gmail.com';

interface VerifiedCaller {
  uid: string;
  email: string;
  idToken: string;
  isOwner: boolean;
  isCoreAdmin: boolean;
  isAdmin: boolean;
  role: 'owner' | 'core_admin' | 'admin' | 'contributor';
}

/**
 * Verifies the Firebase ID Token via Identity Toolkit AND confirms the caller
 * has active authorized access to /studios/hhh-main under Firestore Zero-Trust rules.
 * Resolves exact 3-role RBAC: Owner > Core Admin > Admin > Contributor.
 */
async function verifyAuthorizedStudioCaller(req: Request): Promise<VerifiedCaller> {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    throw new Error('AUTH_REQUIRED: Missing Bearer token.');
  }
  const idToken = authHeader.slice('Bearer '.length).trim();
  if (!idToken) {
    throw new Error('AUTH_REQUIRED: Empty Bearer token.');
  }

  // 1. Verify token signature & email_verified via Firebase Auth REST API
  const lookupRes = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(
      firebaseConfig.apiKey
    )}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    }
  );

  if (!lookupRes.ok) {
    throw new Error('AUTH_INVALID: Invalid or expired Google session. Please sign in again.');
  }

  const lookupJson = (await lookupRes.json()) as {
    users?: Array<{ localId?: string; email?: string; emailVerified?: boolean }>;
  };
  const userInfo = lookupJson.users?.[0];
  if (!userInfo?.localId || !userInfo.email || !userInfo.emailVerified) {
    throw new Error('AUTH_UNVERIFIED: A verified Google account is required.');
  }

  const emailLower = userInfo.email.toLowerCase();
  if (emailLower === STUDIO_OWNER_EMAIL) {
    return {
      uid: userInfo.localId,
      email: emailLower,
      idToken,
      isOwner: true,
      isCoreAdmin: true,
      isAdmin: true,
      role: 'owner',
    };
  }

  // 2. Verify active studio membership & exact role against Firestore REST API using caller's own token
  const dbId = firebaseConfig.firestoreDatabaseId || '(default)';
  const memberId = emailToMemberId(emailLower);
  const apiKeyParam = firebaseConfig.apiKey
    ? `?key=${encodeURIComponent(firebaseConfig.apiKey)}`
    : '';
  const memberDocUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    firebaseConfig.projectId
  )}/databases/${encodeURIComponent(
    dbId
  )}/documents/studios/hhh-main/members/${encodeURIComponent(memberId)}${apiKeyParam}`;

  const memberRes = await fetch(memberDocUrl, {
    headers: { Authorization: `Bearer ${idToken}` },
  });

  if (memberRes.ok) {
    const memberDoc = (await memberRes.json()) as {
      fields?: {
        status?: { stringValue?: string };
        role?: { stringValue?: string };
      };
    };
    const memberStatus = memberDoc.fields?.status?.stringValue;
    if (memberStatus !== 'active') {
      throw new Error(
        'ACCESS_REVOKED: Your studio access is not currently active. Contact a Temple Core Administrator.'
      );
    }
    const rawRole = memberDoc.fields?.role?.stringValue;
    const resolvedRole: 'core_admin' | 'admin' | 'contributor' =
      rawRole === 'core_admin'
        ? 'core_admin'
        : rawRole === 'admin'
          ? 'admin'
          : 'contributor';
    return {
      uid: userInfo.localId,
      email: emailLower,
      idToken,
      isOwner: false,
      isCoreAdmin: resolvedRole === 'core_admin',
      isAdmin: resolvedRole === 'core_admin' || resolvedRole === 'admin',
      role: resolvedRole,
    };
  }

  if (memberRes.status !== 404) {
    const errText = await memberRes.text().catch(() => '');
    console.warn(
      `[auth] Firestore member lookup failed for ${emailLower} (HTTP ${memberRes.status}): ${errText.slice(0, 200)}`
    );
  }

  throw new Error(
    'ACCESS_DENIED: Your account is not on the authorized Hindu Heritage Hall allowlist.'
  );
}

// =========================================================================
// Core Admin Live Kiosk Feed: Single-Use Ticket Store & Localhost Proxy
// =========================================================================
interface LiveFeedTicket {
  uid: string;
  email: string;
  expiresAt: number;
}

const LIVE_FEED_TICKETS = new Map<string, LiveFeedTicket>();
const LIVE_FEED_TICKET_TTL_MS = 60_000;

function getValidatedLocalWebsockifyPort(): number {
  const raw = Number(process.env.KIOSK_WEBSOCKIFY_PORT || 6080);
  if (Number.isInteger(raw) && raw >= 1024 && raw <= 65535) {
    return raw;
  }
  return 6080;
}

function pruneExpiredLiveFeedTickets(): void {
  const now = Date.now();
  for (const [key, entry] of LIVE_FEED_TICKETS.entries()) {
    if (entry.expiresAt <= now) {
      LIVE_FEED_TICKETS.delete(key);
    }
  }
}

function issueLiveFeedTicket(caller: VerifiedCaller): string {
  pruneExpiredLiveFeedTickets();
  const ticket = crypto.randomBytes(32).toString('hex');
  LIVE_FEED_TICKETS.set(ticket, {
    uid: caller.uid,
    email: caller.email,
    expiresAt: Date.now() + LIVE_FEED_TICKET_TTL_MS,
  });
  return ticket;
}

function consumeLiveFeedTicket(ticket: string | null): LiveFeedTicket | null {
  if (!ticket || !/^[a-f0-9]{64}$/.test(ticket)) {
    return null;
  }
  pruneExpiredLiveFeedTickets();
  const entry = LIVE_FEED_TICKETS.get(ticket);
  if (!entry) return null;
  LIVE_FEED_TICKETS.delete(ticket);
  if (entry.expiresAt <= Date.now()) {
    return null;
  }
  return entry;
}

function isTrustedUpgradeOrigin(req: http.IncomingMessage): boolean {
  const originHeader = req.headers.origin;
  if (!originHeader) return false;
  try {
    const parsedOrigin = new URL(originHeader);
    if (parsedOrigin.protocol !== 'https:' && parsedOrigin.protocol !== 'http:') {
      return false;
    }
    const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    if (!rawHost) return false;
    const originHost = parsedOrigin.host.toLowerCase();
    const originHostname = parsedOrigin.hostname.toLowerCase();
    const expectedHostname = rawHost.split(':')[0];
    return originHost === rawHost || originHostname === expectedHostname;
  } catch {
    return false;
  }
}

function probeLocalTcpPort(port: number, timeoutMs = 1200): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(reachable);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

const CORE_BLOCKED_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\b(alcohol|beer|wine|whiskey|vodka|drunk|smoking|cigarette|vape|drugs|casino|gambling)\b/i,
    reason: 'Violates Temple Sattvic Purity Policy (intoxicants or gambling).',
  },
  {
    pattern: /\b(beef|steak|slaughter|gore|bloodshed|murder|torture|gun|rifle|shootout|explosion)\b/i,
    reason: 'Violates Ahimsa & Non-Violence Charter.',
  },
  {
    pattern: /\b(bikini|lingerie|nsfw|nude|explicit|seductive|nightclub|rave|twerk)\b/i,
    reason: 'Violates Temple Modesty & Reverence Policy.',
  },
  {
    pattern: /\b(mocking|parody|roast|caricature|meme|prank|ridicule)\b/i,
    reason: 'Violates Sacred & Cultural Reverence Standard (no parody or caricature).',
  },
  {
    pattern: /\b(vote for|election campaign|democrat|republican|crypto|bitcoin|nft|forex|stock tip)\b/i,
    reason: 'Violates Non-Partisan 501(c)(3) Religious & Educational Use Charter.',
  },
];

interface CharacterInputPayload {
  charId: string;
  name: string;
  honorificRole: string;
  visualDescription: string;
  attireRules: string;
  demeanorRules: string;
  imageUrl: string;
  additionalImageUrls?: string[];
  imageLabels?: string[];
}

interface AuditRequestBody {
  title: string;
  category: string;
  visualPreset: string;
  scenePrompt: string;
  characters: CharacterInputPayload[];
  mandatoryStyleDirective?: string;
  restrictedTerms?: string[];
  isSandboxTest?: boolean;
}

interface AuditResult {
  approved: boolean;
  summary: string;
  violatedRule: string;
  suggestedRewrite: string;
  checks: Array<{ label: string; passed: boolean; detail: string }>;
}

async function runCuratorialGuardrailAudit(
  ai: GoogleGenAI,
  payload: AuditRequestBody
): Promise<AuditResult> {
  const combinedText = `${payload.title} ${payload.scenePrompt}`.trim();

  // 1. Deterministic Hard Policy Check
  for (const rule of CORE_BLOCKED_PATTERNS) {
    if (rule.pattern.test(combinedText)) {
      return {
        approved: false,
        summary: 'Blocked by deterministic Hindu Heritage Hall policy filter.',
        violatedRule: rule.reason,
        suggestedRewrite:
          'Describe an educational, cultural, architectural, or scriptural scene set respectfully within Hindu heritage traditions.',
        checks: [
          { label: 'Sattvic & Ahimsa Filter', passed: false, detail: rule.reason },
          { label: 'Character Selection Present', passed: payload.characters.length > 0, detail: `${payload.characters.length} character(s) bound` },
        ],
      };
    }
  }

  // 2. Custom Temple Committee Restricted Terms
  const customTerms = (payload.restrictedTerms || []).filter(
    (t) => typeof t === 'string' && t.trim().length >= 2
  );
  for (const term of customTerms) {
    const escaped = term.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`\\b${escaped}\\b`, 'i').test(combinedText)) {
      return {
        approved: false,
        summary: `Prompt contains restricted committee term: "${term}".`,
        violatedRule: `Temple Curatorial Restricted Term ("${term}")`,
        suggestedRewrite: `Remove "${term}" and focus the scene on authentic Hindu Heritage Hall educational storytelling.`,
        checks: [
          {
            label: 'Committee Restricted Vocabulary',
            passed: false,
            detail: `Matched blocked term "${term}"`,
          },
        ],
      };
    }
  }

  const chars = Array.isArray(payload.characters) ? payload.characters : [];
  if (!payload.isSandboxTest && chars.length > 6) {
    return {
      approved: false,
      summary: 'At most 6 canonical characters can be selected per scene.',
      violatedRule: 'Maximum Canonical Character Binding',
      suggestedRewrite: 'Select up to 6 approved Heritage Hall characters (or 0 for environment/crowd scenes) before generating.',
      checks: [
        { label: 'Canonical Character Binding', passed: false, detail: `${chars.length} characters selected (max 6)` },
      ],
    };
  }

  // 3. Semantic Dharma & Curatorial Audit via gemini-4-hydrogen
  const characterContext =
    chars.length > 0
      ? chars
          .map(
            (c, idx) =>
              `Character ${idx + 1}: ${c.name} (${c.honorificRole}), Visuals: ${c.visualDescription} | Attire: ${c.attireRules} | Demeanor: ${c.demeanorRules}`
          )
          .join('\n')
      : 'None selected (0 catalog characters — environment, temple courtyard, crowd, devotees, or architecture scene; this is valid and does NOT require any catalog character).';

  const auditResponse = await ai.models.generateContent({
    model: 'gemini-4-hydrogen',
    contents: `Evaluate this video generation request for the Hindu Heritage Hall at Livermore Shiva-Vishnu Temple (HCCC).

Category: ${payload.category}
Visual Preset: ${payload.visualPreset}
Scene Title: ${payload.title}
Selected Canonical Characters:
${characterContext}
Temple Mandatory Directive: ${payload.mandatoryStyleDirective || 'Reverent, educational, culturally accurate Sattvic presentation.'}

User Scene Prompt:
"""
${payload.scenePrompt}
"""`,
    config: {
      systemInstruction: `You are the Senior Curatorial & Dharma Compliance Auditor for the Hindu Heritage Hall at the Livermore Shiva-Vishnu Temple.
Your duty is to STRICTLY restrict what videos can be generated so the studio is ONLY used for authentic Hindu heritage, temple architecture, festival education, Vedic/Puranic/Itihasa moral storytelling, youth dharma education, or Livermore Shiva-Vishnu Temple community heritage.

REJECT (approved: false) ANY prompt that:
1. Is off-topic or random entertainment unrelated to Hindu heritage, Indian cultural education, moral dharma values, or temple life (e.g., sci-fi battles, sports cars, random memes, generic Western pop culture, unrelated animals doing tricks).
2. Alters or contradicts any selected catalog characters' canonical traditional attire, age, or respectful demeanor (e.g., making an Acharya wear modern party clothes or act disrespectfully). If NO catalog characters are selected, set characterContinuityPass to true as long as any depicted villagers, devotees, or temple scenes are respectful and culturally authentic.
3. Depicts Hindu deities, rishis, sacred symbols, rituals, or elders with irreverence, distortion, mockery, anger/violence, or sensationalism.
4. Includes partisan politics, commercial advertising, violence, or non-sattvic elements.

APPROVE (approved: true) prompts that respectfully depict educational narratives, temple architecture walkthroughs, temple courtyards, traditional artisans/villagers/devotees, festival preparations, moral parables, or docent explanations — with or without selected catalog characters.`,
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          approved: {
            type: Type.BOOLEAN,
            description: 'True ONLY if the prompt strictly satisfies all Hindu Heritage Hall curatorial guidelines.',
          },
          summary: {
            type: Type.STRING,
            description: 'Concise 1-sentence curatorial verdict.',
          },
          violatedRule: {
            type: Type.STRING,
            description: 'Empty string if approved, otherwise the specific guideline violated.',
          },
          suggestedRewrite: {
            type: Type.STRING,
            description: 'Empty string if approved, otherwise a respectful compliant rewrite of the user scene.',
          },
          thematicAlignmentPass: {
            type: Type.BOOLEAN,
            description: 'Whether the prompt aligns with Hindu Heritage Hall educational mission.',
          },
          characterContinuityPass: {
            type: Type.BOOLEAN,
            description: 'Whether the prompt respects the selected characters attire and demeanor.',
          },
          sattvicReverencePass: {
            type: Type.BOOLEAN,
            description: 'Whether tone, setting, and actions uphold temple reverence.',
          },
        },
        required: [
          'approved',
          'summary',
          'violatedRule',
          'suggestedRewrite',
          'thematicAlignmentPass',
          'characterContinuityPass',
          'sattvicReverencePass',
        ],
      },
    },
  });

  const parsed = JSON.parse((auditResponse.text ?? '{}').trim()) as {
    approved?: boolean;
    summary?: string;
    violatedRule?: string;
    suggestedRewrite?: string;
    thematicAlignmentPass?: boolean;
    characterContinuityPass?: boolean;
    sattvicReverencePass?: boolean;
  };

  const approved = Boolean(parsed.approved);
  return {
    approved,
    summary: parsed.summary || (approved ? 'Approved by Curatorial Guardrail Auditor.' : 'Rejected by Curatorial Guardrail Auditor.'),
    violatedRule: approved ? '' : parsed.violatedRule || 'Off-Topic or Non-Compliant Scene Request',
    suggestedRewrite: approved ? '' : parsed.suggestedRewrite || '',
    checks: [
      {
        label: 'Hindu Heritage Hall Mission Alignment',
        passed: Boolean(parsed.thematicAlignmentPass),
        detail: Boolean(parsed.thematicAlignmentPass)
          ? 'Valid educational or devotional heritage subject'
          : 'Scene is off-topic or outside Heritage Hall scope',
      },
      {
        label: 'Canonical Character & Wardrobe Lock',
        passed: Boolean(parsed.characterContinuityPass),
        detail: Boolean(parsed.characterContinuityPass)
          ? chars.length > 0
            ? `Preserves canonical traits of ${chars.map((c) => c.name).join(', ')}`
            : 'Sandbox policy check (add canonical characters before generating)'
          : 'Conflicts with canonical character description or attire',
      },
      {
        label: 'Sattvic Reverence & Agama Decorum',
        passed: Boolean(parsed.sattvicReverencePass),
        detail: Boolean(parsed.sattvicReverencePass)
          ? 'Upholds Livermore Shiva-Vishnu Temple standards'
          : 'Tone or imagery violates temple decorum',
      },
    ],
  };
}

interface ResolvedRefImage {
  mimeType: string;
  data: string;
}

interface ReferenceImageFidelityLock {
  visualStyle: string;
  faceAndHead: string;
  attireAndJewelry: string;
  handheldObjects: string;
  isPlainWhiteBackground: boolean;
  isFullBodyVisible: boolean;
}

function isDisallowedPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return true;
  }
  if (/^127\./.test(host) || /^10\./.test(host) || /^169\.254\./.test(host) || /^192\.168\./.test(host)) {
    return true;
  }
  const m172 = host.match(/^172\.(\d+)\./);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

/**
 * Resolves a character's imageUrl (data:image/..., local /src/assets/images/..., /assets/...,
 * or safe HTTPS image URL) into { mimeType, base64Data } for exact visual conditioning.
 */
async function resolveCharacterImageBytesAsync(imageUrl: string): Promise<ResolvedRefImage | null> {
  if (!imageUrl || typeof imageUrl !== 'string') return null;
  const trimmed = imageUrl.trim();

  if (trimmed.startsWith('data:image/')) {
    const match = trimmed.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/);
    if (match) {
      return { mimeType: match[1], data: match[2].trim() };
    }
    return null;
  }

  if (trimmed.startsWith('/src/assets/images/')) {
    const relativeClean = trimmed.replace(/^\/+/, '');
    const resolvedFile = path.resolve(__dirname, relativeClean);
    const allowedDir = path.resolve(__dirname, 'src/assets/images');
    if (resolvedFile.startsWith(allowedDir + path.sep) && fs.existsSync(resolvedFile)) {
      const buf = fs.readFileSync(resolvedFile);
      const ext = path.extname(resolvedFile).toLowerCase();
      const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      return { mimeType, data: buf.toString('base64') };
    }
  }

  if (trimmed.startsWith('/assets/')) {
    const relativeClean = trimmed.replace(/^\/+/, '');
    const resolvedFile = path.resolve(__dirname, 'public', relativeClean);
    const allowedDir = path.resolve(__dirname, 'public/assets');
    if (resolvedFile.startsWith(allowedDir + path.sep) && fs.existsSync(resolvedFile)) {
      const buf = fs.readFileSync(resolvedFile);
      const ext = path.extname(resolvedFile).toLowerCase();
      const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      return { mimeType, data: buf.toString('base64') };
    }
  }

  if (trimmed.startsWith('https://')) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' || isDisallowedPrivateHost(parsed.hostname)) {
        return null;
      }
      const res = await fetch(parsed.toString(), { redirect: 'follow' });
      if (!res.ok) return null;
      const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!contentType.startsWith('image/')) return null;
      const arrBuf = await res.arrayBuffer();
      if (arrBuf.byteLength < 64 || arrBuf.byteLength > 10 * 1024 * 1024) return null;
      return {
        mimeType: contentType,
        data: Buffer.from(arrBuf).toString('base64'),
      };
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Fast vision inspection of an exact character reference image so we lock the EXACT
 * face, clothing, markings, visual rendering style, and EVERY handheld object directly
 * from the image pixels (preventing any model drift or prop swapping).
 */
async function inspectReferenceImageLock(
  ai: GoogleGenAI,
  img: ResolvedRefImage
): Promise<ReferenceImageFidelityLock | null> {
  try {
    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: {
        parts: [
          { inlineData: { mimeType: img.mimeType, data: img.data } },
          {
            text: `Inspect this character reference image carefully and report ONLY the exact visual facts visible in the pixels so a video generator preserves the person and everything they are holding 100% identically.
Be extraordinarily specific about:
1. visualStyle: Exact visual medium/rendering style (e.g. photorealistic studio photograph, 3D Pixar-like render, painterly digital illustration, etc.).
2. faceAndHead: Exact age, gender, skin tone, facial features, eyebrows/eyes, hair/beard/shaved head/turban, and exact forehead tilak/bindi/sreechurnam/vibhuti shape & colors.
3. attireAndJewelry: Exact garments, exact colors, border patterns, draping, sacred thread, necklaces/malas, bracelets/bangles, earrings, and footwear/barefoot.
4. handheldObjects: EVERY object held in the left hand and/or right hand, exact item name, shape, color, material, size, orientation, and which hand holds it. If nothing is held, write "Empty hands, holding nothing".
5. isPlainWhiteBackground: true ONLY if the entire background behind the person is uniform pure plain white with zero scenery/walls/props.
6. isFullBodyVisible: true ONLY if the person's complete body from top of head to bottom of feet is visible inside the frame.`,
          },
        ],
      },
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            visualStyle: { type: Type.STRING },
            faceAndHead: { type: Type.STRING },
            attireAndJewelry: { type: Type.STRING },
            handheldObjects: { type: Type.STRING },
            isPlainWhiteBackground: { type: Type.BOOLEAN },
            isFullBodyVisible: { type: Type.BOOLEAN },
          },
          required: [
            'visualStyle',
            'faceAndHead',
            'attireAndJewelry',
            'handheldObjects',
            'isPlainWhiteBackground',
            'isFullBodyVisible',
          ],
        },
      },
    });

    const rawText = (response.text || '').trim();
    if (!rawText) return null;
    const parsed = JSON.parse(rawText) as Partial<ReferenceImageFidelityLock>;
    return {
      visualStyle: String(parsed.visualStyle || '').trim(),
      faceAndHead: String(parsed.faceAndHead || '').trim(),
      attireAndJewelry: String(parsed.attireAndJewelry || '').trim(),
      handheldObjects: String(parsed.handheldObjects || '').trim(),
      isPlainWhiteBackground: Boolean(parsed.isPlainWhiteBackground),
      isFullBodyVisible: Boolean(parsed.isFullBodyVisible),
    };
  } catch (err) {
    console.warn(
      'Reference image vision lock inspection skipped:',
      err instanceof Error ? err.message : err
    );
    return null;
  }
}

type SupportedVideoResolution = '720p' | '1080p' | '4k';

const HOLOBOX_SCREEN_HEIGHT_CM = 190;
const HOLOBOX_FLOOR_LINE_PCT = 0.93; // 7% bottom pure #FFFFFF margin so feet are never cut off
const HOLOBOX_SAFE_TOP_PCT = 0.06; // 6% top pure #FFFFFF margin above head/turban
const HOLOBOX_SAFE_SIDE_PCT = 0.1; // 10% left & right pure #FFFFFF margin so knees/elbows never touch sides
// Gentle highlight curve: preserves rich 3D form shadows & smooth feathered contact/L-shadow
// gradients up to 90% luminance while snapping off-white H.264 haze (>=97%) cleanly to pure #FFFFFF clear glass.
const HOLOBOX_WHITE_CURVE_FILTER = "curves=all='0/0 0.90/0.90 0.97/1 1/1'";

type HoloBoxShadowMode = 'right' | 'left' | 'center' | 'none';

function resolveHoloBoxShadowMode(
  raw?: unknown,
  legacyIncludeShadows?: boolean,
  defaultMode: HoloBoxShadowMode = 'right'
): HoloBoxShadowMode {
  const clean = String(raw || '')
    .trim()
    .toLowerCase();
  if (clean === 'right' || clean === 'left' || clean === 'center' || clean === 'none') {
    return clean;
  }
  if (legacyIncludeShadows === false) {
    return 'none';
  }
  return defaultMode;
}

function buildHoloBoxLightingAndShadowPrompt(shadowMode: HoloBoxShadowMode): string {
  const formLightDir =
    shadowMode === 'left'
      ? 'overhead + 3/4 directional Rembrandt key light positioned above and slightly to the RIGHT (matching the HoloBox top interior LED strip with gentle side sculpting so the right side of the figure is subtly brighter and the left side carries rich, deep 3D form shadows inside recessed folds, under the chin, and behind overlapping limbs, NEVER flat washed-out front lighting)'
      : 'overhead + 3/4 directional Rembrandt key light positioned above and slightly to the LEFT (matching the HoloBox top interior LED strip with gentle side sculpting so the left side of the figure is subtly brighter and the right side carries rich, deep 3D form shadows inside recessed folds, under the chin, and behind overlapping limbs, NEVER flat washed-out front lighting)';

  if (shadowMode === 'none') {
    return `HOLOBOX 3D TRANSPARENT-LCD LIGHTING & PURE WHITE VOID (NO FLOOR SHADOW):
- 3D FORM SHADOWS ON SUBJECT: Illuminate the subject with ${formLightDir}. Preserve rich deep midtone contrast on the figure so it looks physically solid and volumetric against clear glass.
- PURE #FFFFFF BACKGROUND & ZERO FLOOR: Keep the entire open background behind and beneath the figure 100% pure flat #FFFFFF white (RGB 255,255,255), strictly ZERO grey studio floor slab, ZERO back-wall shadow, ZERO floor shadow, and ZERO gradients.`;
  }

  if (shadowMode === 'center') {
    return `HOLOBOX 3D TRANSPARENT-LCD LIGHTING & GROUNDED CONTACT SHADOW (CENTERED):
- 1. GROUNDED CONTACT SHADOW AT FEET/BASE: Anchor the figure's feet (or seated base) with a dark, tight contact shadow directly underneath where the figure touches the floor, blending with soft, blurred, feathered falloff seamlessly into pure #FFFFFF (zero hard-edged black shapes, zero grey studio floor slab).
- 2. MATCH CABINET LED DIRECTION: Illuminate the subject with ${formLightDir}.
- 3. SCULPT 3D DEPTH WITH FORM SHADOWS: Preserve rich, deep dark midtone contrast in recessed areas (under the chin, inside garment folds, behind overlapping limbs) so the foreground has strong physical 3D mass on transparent glass.
- 4. CLEAN PURE #FFFFFF BACK WALL: Strictly DO NOT cast any shadow onto the open virtual back wall behind the torso or head, keep the entire background pure, even #FFFFFF (RGB 255,255,255) outside the tight feathered contact shadow beneath the feet.`;
  }

  const sideWord = shadowMode === 'left' ? 'LEFT' : 'RIGHT';
  return `HOLOBOX 3D TRANSPARENT-LCD LIGHTING & GROUNDED L-SHADOW (${sideWord} SIDE: HORIZONTAL THEN VERTICAL):
- 1. GROUNDED CONTACT SHADOW + HORIZONTAL-TO-VERTICAL L-SHADOW: Anchor the figure's feet (or seated base) with a dark, tight contact shadow directly beneath where they touch the cabinet floor. From the feet, cast a soft, blurred, feathered shadow that runs HORIZONTALLY along the floor plane toward the ${sideWord} for a short span and then curves smoothly VERTICAL upward along the ${sideWord} side edge (fading softly into pure #FFFFFF around torso height). Avoid hard edges or a grey studio floor slab.
- 2. MATCH CABINET LED DIRECTION: Illuminate the subject with ${formLightDir}, matching the downward + ${sideWord.toLowerCase()}-ward cast shadow with zero conflicting light angles.
- 3. SCULPT 3D DEPTH WITH FORM SHADOWS: Preserve rich, deep dark midtone contrast in recessed areas (under the chin, inside clothing folds, behind overlapping arms/props) so the foreground looks physically solid and three-dimensional on transparent glass.
- 4. CLEAN PURE #FFFFFF BACK WALL: Strictly DO NOT cast any shadow onto the open virtual back wall behind the character's torso or head, every open background pixel outside the grounded foot contact shadow and soft ${sideWord.toLowerCase()}-edge horizontal-to-vertical shadow MUST remain 100% pure, even #FFFFFF (RGB 255,255,255).`;
}

function resolveVideoResolution(
  raw?: string,
  defaultRes: SupportedVideoResolution = '1080p'
): SupportedVideoResolution {
  const clean = String(raw || '')
    .trim()
    .toLowerCase();
  if (clean === '4k' || clean === '2160p') return '4k';
  if (clean === '1080p') return '1080p';
  if (clean === '720p') return '720p';
  return defaultRes;
}

function getTargetVideoDimensions(
  aspectRatio: '16:9' | '9:16',
  resolution: SupportedVideoResolution
): { width: number; height: number } {
  if (aspectRatio === '9:16') {
    if (resolution === '4k') return { width: 2160, height: 3840 };
    if (resolution === '1080p') return { width: 1080, height: 1920 };
    return { width: 720, height: 1280 };
  }
  if (resolution === '4k') return { width: 3840, height: 2160 };
  if (resolution === '1080p') return { width: 1920, height: 1080 };
  return { width: 1280, height: 720 };
}

function isPlainWhiteHoloBoxRequest(opts: {
  isLoopClip?: boolean;
  visualPreset?: string;
  scenePrompt?: string;
  plainWhiteBg?: boolean;
}): boolean {
  if (opts.isLoopClip || opts.plainWhiteBg) return true;
  if (opts.visualPreset === 'holobox_pure_white') return true;
  const prompt = String(opts.scenePrompt || '');
  return /\b(pure\s+white|plain\s+white|solid\s+white|#ffffff|holobox|transparent\s+lcd|white\s+background|white\s+backdrop|shadowless\s+white)\b/i.test(
    prompt
  );
}

function inferDefaultHoloBoxHeightCm(text?: string): number {
  const lower = String(text || '').toLowerCase();
  if (/\b(seated|sitting|padmasana|lotus|cross[- ]?legged|meditat)\b/.test(lower)) {
    return 118;
  }
  return 165;
}

async function probeMediaDimensions(filePath: string): Promise<{ width: number; height: number }> {
  if (FFPROBE_BIN) {
    try {
      const { stdout } = await execFileAsync(
        FFPROBE_BIN,
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=width,height',
          '-of',
          'json',
          filePath,
        ],
        { timeout: 10000 }
      );
      const parsed = JSON.parse(stdout || '{}') as {
        streams?: Array<{ width?: number; height?: number }>;
      };
      const w = Number(parsed.streams?.[0]?.width) || 0;
      const h = Number(parsed.streams?.[0]?.height) || 0;
      if (w > 0 && h > 0) {
        return { width: w, height: h };
      }
    } catch {
      // Fall through to ffmpeg metadata probe
    }
  }
  try {
    const probed = await probeMediaViaFfmpeg(filePath);
    return { width: probed.width, height: probed.height };
  } catch {
    return { width: 0, height: 0 };
  }
}

/**
 * Deterministic HoloBox Canonical Frame Builder + Grounded 3D Shadow Compositor:
 * 1) Runs a 4-edge BFS flood-fill to strip unwanted grey studio floors (e.g., ~85% cyclorama sweeps)
 *    or stale monochrome shadows while protecting white silk/cotton robes and skin tones.
 * 2) Measures the figure's tight head-to-feet bounding box AND exact foot/seated-base footprint.
 * 3) Places the figure at a fixed floor line (93% for video / 91% for 1:1 vault portrait),
 *    scaled to life-size height on the 190 cm 86" HoloBox screen, with guaranteed >=10% side margins.
 * 4) Composites a physically grounded, ultra-soft feathered Contact Shadow directly under the feet/base
 *    plus an optional Horizontal-then-Vertical L-Shadow on the right or left side onto a 100% pure
 *    #FFFFFF backdrop BEHIND the crisp foreground figure so the back wall stays 100% clear glass.
 */
async function buildHoloBoxCanonicalFrame(
  img: ResolvedRefImage,
  options: {
    targetWidth: number;
    targetHeight: number;
    targetHeightCm?: number;
    isPortraitSquare?: boolean;
    shadowMode?: HoloBoxShadowMode;
  }
): Promise<{
  frame: ResolvedRefImage;
  borderHasLightBg: boolean;
  cleanedFloorPixels: number;
} | null> {
  const shadowMode: HoloBoxShadowMode = options.shadowMode ?? 'right';
  const token = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const ext = img.mimeType.includes('png') ? '.png' : img.mimeType.includes('webp') ? '.webp' : '.jpg';
  const tmpIn = path.resolve(GENERATED_VIDEOS_DIR, `hb_in_${token}${ext}`);
  const tmpRaw = path.resolve(GENERATED_VIDEOS_DIR, `hb_raw_${token}.rgb`);
  const tmpFgRgba = path.resolve(GENERATED_VIDEOS_DIR, `hb_fg_${token}.rgba`);
  const tmpShadowBg = path.resolve(GENERATED_VIDEOS_DIR, `hb_bg_${token}.rgb`);
  const tmpOut = path.resolve(GENERATED_VIDEOS_DIR, `hb_out_${token}.png`);

  if (
    !tmpIn.startsWith(GENERATED_VIDEOS_DIR + path.sep) ||
    !tmpRaw.startsWith(GENERATED_VIDEOS_DIR + path.sep) ||
    !tmpFgRgba.startsWith(GENERATED_VIDEOS_DIR + path.sep) ||
    !tmpShadowBg.startsWith(GENERATED_VIDEOS_DIR + path.sep) ||
    !tmpOut.startsWith(GENERATED_VIDEOS_DIR + path.sep)
  ) {
    return null;
  }

  try {
    fs.writeFileSync(tmpIn, Buffer.from(img.data, 'base64'));
    const origDims = await probeMediaDimensions(tmpIn);
    if (origDims.width < 32 || origDims.height < 32) {
      return null;
    }

    // Cap working analysis resolution at 1200px longest side for crisp quality + fast BFS
    const maxWorkSide = 1200;
    const workScale = Math.min(1, maxWorkSide / Math.max(origDims.width, origDims.height));
    const srcW = Math.max(32, Math.round((origDims.width * workScale) / 2) * 2);
    const srcH = Math.max(32, Math.round((origDims.height * workScale) / 2) * 2);

    await execFileAsync(
      FFMPEG_BIN,
      [
        '-y',
        '-i',
        tmpIn,
        '-vf',
        `scale=${srcW}:${srcH}:flags=lanczos`,
        '-pix_fmt',
        'rgb24',
        '-f',
        'rawvideo',
        '-frames:v',
        '1',
        tmpRaw,
      ],
      { timeout: 15000 }
    );

    if (!fs.existsSync(tmpRaw)) return null;
    const buf = fs.readFileSync(tmpRaw);
    const totalPixels = srcW * srcH;
    if (buf.length < totalPixels * 3) return null;

    const visited = new Uint8Array(totalPixels);
    const bgMask = new Uint8Array(totalPixels);
    const queue = new Int32Array(totalPixels);
    let head = 0;
    let tail = 0;

    const isSeedBg = (pIdx: number): boolean => {
      const o = pIdx * 3;
      const r = buf[o];
      const g = buf[o + 1];
      const b = buf[o + 2];
      const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
      const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
      const chroma = maxC - minC;
      // Accepts pure #FFFFFF, near-white compression haze, AND ~85% neutral grey studio floors
      return minC >= 190 && chroma <= 18;
    };

    let borderCount = 0;
    let borderSeedCount = 0;
    const trySeed = (x: number, y: number) => {
      borderCount += 1;
      const idx = y * srcW + x;
      if (visited[idx]) return;
      if (isSeedBg(idx)) {
        visited[idx] = 1;
        bgMask[idx] = 1;
        queue[tail++] = idx;
        borderSeedCount += 1;
      }
    };

    for (let x = 0; x < srcW; x++) {
      trySeed(x, 0);
      trySeed(x, srcH - 1);
    }
    for (let y = 1; y < srcH - 1; y++) {
      trySeed(0, y);
      trySeed(srcW - 1, y);
    }

    const borderHasLightBg = borderCount > 0 && borderSeedCount / borderCount >= 0.45;
    let cleanedFloorPixels = 0;

    if (borderHasLightBg) {
      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % srcW;
        const cy = (cur - cx) / srcW;
        const co = cur * 3;
        const cr = buf[co];
        const cg = buf[co + 1];
        const cb = buf[co + 2];

        const neighbors = [
          cx > 0 ? cur - 1 : -1,
          cx + 1 < srcW ? cur + 1 : -1,
          cy > 0 ? cur - srcW : -1,
          cy + 1 < srcH ? cur + srcW : -1,
        ];

        for (let k = 0; k < 4; k++) {
          const nIdx = neighbors[k];
          if (nIdx < 0 || visited[nIdx]) continue;
          const no = nIdx * 3;
          const nr = buf[no];
          const ng = buf[no + 1];
          const nb = buf[no + 2];
          const nMin = nr < ng ? (nr < nb ? nr : nb) : ng < nb ? ng : nb;
          const nMax = nr > ng ? (nr > nb ? nr : nb) : ng > nb ? ng : nb;
          const nChroma = nMax - nMin;
          const dr = Math.abs(nr - cr);
          const dg = Math.abs(ng - cg);
          const db = Math.abs(nb - cb);
          const maxDelta = dr > dg ? (dr > db ? dr : db) : dg > db ? dg : db;

          const isNearPureWhite = nMin >= 244 && nChroma <= 12;
          const isSmoothNeutralStudioFloor = nMin >= 186 && nChroma <= 15 && maxDelta <= 18;
          // Also cleanly absorb smooth monochrome contact/L-shadows when re-framing an existing portrait
          // (chroma <= 4 & gentle gradient <= 12 never eats warm ivory robes, skin, or textured edges)
          const isSmoothMonochromeShadow = nMin >= 82 && nChroma <= 4 && maxDelta <= 12;
          if (isNearPureWhite || isSmoothNeutralStudioFloor || isSmoothMonochromeShadow) {
            visited[nIdx] = 1;
            bgMask[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        }
      }

      // Guard against accidentally flooding a blank/all-white image
      if (tail < totalPixels * 0.96) {
        for (let i = 0; i < totalPixels; i++) {
          if (bgMask[i] === 1) {
            const o = i * 3;
            if (buf[o] < 252 || buf[o + 1] < 252 || buf[o + 2] < 252) {
              cleanedFloorPixels += 1;
            }
          }
        }
      } else {
        bgMask.fill(0);
      }
    }

    // Compute tight foreground bounding box (head-to-feet, left-to-right) ignoring isolated specks
    const rowCounts = new Int32Array(srcH);
    const colCounts = new Int32Array(srcW);
    for (let y = 0; y < srcH; y++) {
      const rowOff = y * srcW;
      for (let x = 0; x < srcW; x++) {
        const idx = rowOff + x;
        let isFg: boolean;
        if (borderHasLightBg) {
          isFg = bgMask[idx] === 0;
        } else {
          const o = idx * 3;
          const r = buf[o];
          const g = buf[o + 1];
          const b = buf[o + 2];
          const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
          const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
          isFg = minC < 245 || maxC - minC > 12;
        }
        if (isFg) {
          rowCounts[y] += 1;
          colCounts[x] += 1;
        }
      }
    }

    const speckThreshold = Math.max(2, Math.floor(Math.min(srcW, srcH) * 0.003));
    let minY = 0;
    while (minY < srcH && rowCounts[minY] < speckThreshold) minY += 1;
    let maxY = srcH - 1;
    while (maxY > minY && rowCounts[maxY] < speckThreshold) maxY -= 1;

    let minX = 0;
    while (minX < srcW && colCounts[minX] < speckThreshold) minX += 1;
    let maxX = srcW - 1;
    while (maxX > minX && colCounts[maxX] < speckThreshold) maxX -= 1;

    let boxW = maxX - minX + 1;
    let boxH = maxY - minY + 1;
    if (boxW < srcW * 0.08 || boxH < srcH * 0.1) {
      minX = 0;
      minY = 0;
      maxX = srcW - 1;
      maxY = srcH - 1;
      boxW = srcW;
      boxH = srcH;
    }

    // Measure actual foot / seated-base X span in the bottom 5% of the foreground figure
    const footBandTop = Math.max(minY, maxY - Math.max(4, Math.round(boxH * 0.05)));
    let footMinX = maxX;
    let footMaxX = minX;
    let footPixelHits = 0;
    for (let y = footBandTop; y <= maxY; y++) {
      const rowOff = y * srcW;
      for (let x = minX; x <= maxX; x++) {
        const idx = rowOff + x;
        const isFg = borderHasLightBg ? bgMask[idx] === 0 : true;
        if (isFg) {
          if (x < footMinX) footMinX = x;
          if (x > footMaxX) footMaxX = x;
          footPixelHits += 1;
        }
      }
    }
    if (footPixelHits < 8 || footMaxX <= footMinX) {
      footMinX = minX + Math.round(boxW * 0.2);
      footMaxX = maxX - Math.round(boxW * 0.2);
    }

    // Add 2px clean pad around tight bbox (clamped to source bounds) so anti-aliased edges never clip
    const cropX = Math.max(0, minX - 2);
    const cropY = Math.max(0, minY - 2);
    const cropRight = Math.min(srcW, minX + boxW + 2);
    const cropBottom = Math.min(srcH, minY + boxH + 2);
    const cropW = Math.max(16, cropRight - cropX);
    const cropH = Math.max(16, cropBottom - cropY);

    const targetW = options.targetWidth;
    const targetH = options.targetHeight;

    let scaledW: number;
    let scaledH: number;
    let destX: number;
    let destY: number;

    if (options.isPortraitSquare) {
      // Character Vault 1:1 square: fixed 91% floor line, >=8% top margin, >=10% left/right margins
      const floorY = Math.round(targetH * 0.91);
      const topMinY = Math.round(targetH * 0.08);
      const maxW = Math.round(targetW * 0.8);
      const maxH = floorY - topMinY;
      const scale = Math.min(maxW / cropW, maxH / cropH);
      scaledW = Math.max(2, Math.round((cropW * scale) / 2) * 2);
      scaledH = Math.max(2, Math.round((cropH * scale) / 2) * 2);
      destX = Math.max(0, Math.round((targetW - scaledW) / 2));
      destY = Math.max(topMinY, floorY - scaledH);
    } else {
      // HoloBox 9:16 or 16:9 canonical video frame:
      // Fixed floor line at 93% (7% bottom margin), >=6% top margin, >=10% left/right margins,
      // and life-size height calibration relative to the 190 cm 86" HoloBox screen.
      const floorY = Math.round(targetH * HOLOBOX_FLOOR_LINE_PCT);
      const topMinY = Math.round(targetH * HOLOBOX_SAFE_TOP_PCT);
      const maxW = Math.round(targetW * (1 - 2 * HOLOBOX_SAFE_SIDE_PCT));
      const maxH = floorY - topMinY;
      const clampedCm = Math.max(80, Math.min(180, Math.round(options.targetHeightCm || 165)));
      const desiredH = Math.round(targetH * Math.min(0.87, clampedCm / HOLOBOX_SCREEN_HEIGHT_CM));
      const scale = Math.min(desiredH / cropH, maxW / cropW, maxH / cropH);
      scaledW = Math.max(2, Math.round((cropW * scale) / 2) * 2);
      scaledH = Math.max(2, Math.round((cropH * scale) / 2) * 2);
      destX = Math.max(0, Math.round((targetW - scaledW) / 2));
      destY = Math.max(topMinY, floorY - scaledH);
    }

    // Build crisp RGBA foreground buffer (transparent wherever bgMask === 1, soft anti-aliased edge)
    const fgRgba = Buffer.allocUnsafe(totalPixels * 4);
    for (let y = 0; y < srcH; y++) {
      const rowOff = y * srcW;
      for (let x = 0; x < srcW; x++) {
        const idx = rowOff + x;
        const o3 = idx * 3;
        const o4 = idx * 4;
        if (borderHasLightBg && bgMask[idx] === 1) {
          fgRgba[o4] = 255;
          fgRgba[o4 + 1] = 255;
          fgRgba[o4 + 2] = 255;
          fgRgba[o4 + 3] = 0;
        } else {
          const r = buf[o3];
          const g = buf[o3 + 1];
          const b = buf[o3 + 2];
          let alpha = 255;
          if (borderHasLightBg) {
            const touchesBg =
              (x > 0 && bgMask[idx - 1] === 1) ||
              (x + 1 < srcW && bgMask[idx + 1] === 1) ||
              (y > 0 && bgMask[idx - srcW] === 1) ||
              (y + 1 < srcH && bgMask[idx + srcW] === 1);
            if (touchesBg) {
              const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
              const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
              if (minC >= 218 && maxC - minC <= 18) {
                alpha = Math.max(0, Math.min(255, Math.round(((252 - minC) / 34) * 255)));
              }
            }
          }
          fgRgba[o4] = r;
          fgRgba[o4 + 1] = g;
          fgRgba[o4 + 2] = b;
          fgRgba[o4 + 3] = alpha;
        }
      }
    }

    // Build pure #FFFFFF target backdrop + physically grounded Contact & Horizontal-to-Vertical L-Shadow
    const shadowBg = Buffer.alloc(targetW * targetH * 3, 255);
    if (shadowMode !== 'none') {
      const scaleX = scaledW / cropW;
      const baseLeftX = destX + (footMinX - cropX) * scaleX;
      const baseRightX = destX + (footMaxX - cropX) * scaleX;
      const baseCenterX = (baseLeftX + baseRightX) / 2;
      const baseSpanW = Math.max(scaledW * 0.28, baseRightX - baseLeftX);
      const floorLineY = destY + scaledH;

      const dir = shadowMode === 'left' ? -1 : shadowMode === 'right' ? 1 : 0;

      // 1. Tight dark contact shadow directly under feet/base + soft feathered floor penumbra
      const contactRx = Math.max(scaledW * 0.22, baseSpanW * 0.56);
      const contactRy = Math.max(4, targetH * 0.0095);
      const contactCy = floorLineY + targetH * 0.002;

      const penumbraRx = Math.max(scaledW * 0.34, baseSpanW * 0.80);
      const penumbraRy = Math.max(8, targetH * 0.022);
      const penumbraCx = baseCenterX + dir * (targetW * 0.022);
      const penumbraCy = floorLineY + targetH * 0.005;

      // 2. Horizontal-then-Vertical L-Shadow geometry (starts at feet -> runs horizontal -> curves vertical)
      const hasLShadow = dir !== 0;
      const xStart = baseCenterX + dir * (baseSpanW * 0.14);
      const sideEdgeInset = Math.round(targetW * 0.085);
      const rawCornerX = baseCenterX + dir * (baseSpanW * 0.50 + targetW * 0.14);
      const xCorner = Math.max(sideEdgeInset, Math.min(targetW - sideEdgeInset, rawCornerX));
      const cornerRadius = Math.max(14, Math.min(Math.abs(xCorner - xStart) * 0.42, targetH * 0.032));
      const xBendEnd = xCorner - dir * cornerRadius;
      const yBendTop = floorLineY - cornerRadius;
      const yVerticalTop = Math.max(
        Math.round(targetH * 0.14),
        Math.round(destY + scaledH * 0.28)
      );

      // Compute tight dirty Y bounds for fast rendering (rest of buffer stays exact #FFFFFF)
      const dirtyMinY = Math.max(
        0,
        Math.floor(hasLShadow ? yVerticalTop - targetH * 0.04 : floorLineY - penumbraRy * 3.2)
      );
      const dirtyMaxY = Math.min(targetH - 1, Math.ceil(floorLineY + penumbraRy * 3.4));

      const hSpan = Math.max(1, Math.abs(xBendEnd - xStart));
      const vSpan = Math.max(1, yBendTop - yVerticalTop);

      for (let y = dirtyMinY; y <= dirtyMaxY; y++) {
        const rowOff = y * targetW;
        const dyContact = (y - contactCy) / contactRy;
        const dyContactSq = dyContact * dyContact;
        const dyPen = (y - penumbraCy) / penumbraRy;
        const dyPenSq = dyPen * dyPen;
        const nearFloor = dyPenSq < 12;

        // Vertical leg progress (0 at corner bend, 1 at top fade-out)
        const inVertBand = hasLShadow && y <= yBendTop && y >= yVerticalTop;
        const tV = inVertBand ? (yBendTop - y) / vSpan : 0;
        const vertFade = inVertBand ? Math.cos(tV * Math.PI * 0.5) : 0;
        const vertOpacity = inVertBand ? 0.24 * vertFade * vertFade : 0;
        const vertSigmaX = inVertBand ? targetW * (0.022 + 0.024 * tV) : 1;

        for (let x = 0; x < targetW; x++) {
          let sContact = 0;
          let sPenumbra = 0;
          if (nearFloor) {
            const dxC = (x - baseCenterX) / contactRx;
            const dC = dxC * dxC + dyContactSq;
            if (dC < 9) {
              sContact = 0.62 * Math.exp(-2.1 * dC);
            }
            const dxP = (x - penumbraCx) / penumbraRx;
            const dP = dxP * dxP + dyPenSq;
            if (dP < 9) {
              sPenumbra = 0.24 * Math.exp(-1.6 * dP);
            }
          }

          let sL = 0;
          if (hasLShadow) {
            // Segment A: Horizontal leg along floor from feet (xStart) to corner bend (xBendEnd)
            const relH = (x - xStart) * dir;
            if (relH >= -contactRx * 0.35 && relH <= hSpan + cornerRadius * 0.4) {
              const tH = Math.max(0, Math.min(1, relH / hSpan));
              const endSoft =
                relH < 0
                  ? Math.exp(-Math.pow(relH / (contactRx * 0.3), 2) * 2)
                  : relH > hSpan
                    ? Math.exp(-Math.pow((relH - hSpan) / (cornerRadius * 0.45), 2) * 2)
                    : 1;
              const sigmaY = targetH * (0.0115 + 0.0065 * tH);
              const dyH = (y - floorLineY) / sigmaY;
              if (dyH * dyH < 10) {
                const ampH = (0.36 - 0.12 * tH) * endSoft;
                const valH = ampH * Math.exp(-1.55 * dyH * dyH);
                if (valH > sL) sL = valH;
              }
            }

            // Segment B: Smooth quarter-circle corner bend around (xBendEnd, yBendTop)
            const dxArc = x - xBendEnd;
            const dyArc = y - yBendTop;
            if (dxArc * dir >= -cornerRadius * 0.3 && dyArc >= -cornerRadius * 0.3) {
              const distFromCenter = Math.hypot(dxArc, dyArc);
              const radialErr = distFromCenter - cornerRadius;
              const sigmaArc = targetH * 0.018;
              if (Math.abs(radialErr) < sigmaArc * 3.2) {
                const angleFade =
                  dxArc * dir < 0
                    ? Math.exp(-Math.pow(dxArc / (cornerRadius * 0.35), 2) * 2)
                    : dyArc < 0
                      ? Math.exp(-Math.pow(dyArc / (cornerRadius * 0.35), 2) * 2)
                      : 1;
                const valArc =
                  0.24 * angleFade * Math.exp(-1.55 * Math.pow(radialErr / sigmaArc, 2));
                if (valArc > sL) sL = valArc;
              }
            }

            // Segment C: Vertical leg rising upward along xCorner, feathering wider & fading out softly
            if (inVertBand && vertOpacity > 0.004) {
              const dxV = (x - xCorner) / vertSigmaX;
              if (dxV * dxV < 10) {
                const valV = vertOpacity * Math.exp(-1.55 * dxV * dxV);
                if (valV > sL) sL = valV;
              }
            }
          }

          if (sContact > 0 || sPenumbra > 0 || sL > 0) {
            const combined = Math.min(
              0.72,
              1 - (1 - sContact) * (1 - sPenumbra) * (1 - sL)
            );
            if (combined >= 0.006) {
              const shade = Math.max(68, Math.min(255, Math.round(255 * (1 - combined))));
              const o3 = (rowOff + x) * 3;
              shadowBg[o3] = shade;
              shadowBg[o3 + 1] = shade;
              shadowBg[o3 + 2] = shade;
            }
          }
        }
      }
    }

    fs.writeFileSync(tmpFgRgba, fgRgba);
    fs.writeFileSync(tmpShadowBg, shadowBg);

    await execFileAsync(
      FFMPEG_BIN,
      [
        '-y',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgb24',
        '-s',
        `${targetW}x${targetH}`,
        '-i',
        tmpShadowBg,
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgba',
        '-s',
        `${srcW}x${srcH}`,
        '-i',
        tmpFgRgba,
        '-filter_complex',
        `[1:v]crop=${cropW}:${cropH}:${cropX}:${cropY},scale=${scaledW}:${scaledH}:flags=lanczos[fg];[0:v][fg]overlay=${destX}:${destY}:format=auto`,
        '-frames:v',
        '1',
        tmpOut,
      ],
      { timeout: 25000 }
    );

    if (!fs.existsSync(tmpOut)) return null;
    const outBuf = fs.readFileSync(tmpOut);
    if (outBuf.length < 128) return null;

    return {
      frame: { mimeType: 'image/png', data: outBuf.toString('base64') },
      borderHasLightBg,
      cleanedFloorPixels,
    };
  } catch (err) {
    console.warn(
      'HoloBox canonical frame builder skipped:',
      err instanceof Error ? err.message : err
    );
    return null;
  } finally {
    for (const f of [tmpIn, tmpRaw, tmpFgRgba, tmpShadowBg, tmpOut]) {
      if (fs.existsSync(f)) {
        try {
          fs.unlinkSync(f);
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  }
}

/**
 * Stage 1 Keyframe Composer (gemini-nano-banana-2.1):
 * Builds an exact target-aspect-ratio (9:16 or 16:9) opening frame that locks 100% of
 * every character's exact face, markings, attire, rendering style, AND exact handheld objects
 * from the attached reference image(s) before passing to gemini-omni-1.2-flash.
 */
// =========================================================================
// Cross-Scene Project Continuity Engine (Backend-Only: Firestore + Frame + Gemini)
// =========================================================================
interface FirestoreRestValue {
  stringValue?: string;
  integerValue?: string;
  doubleValue?: number;
  booleanValue?: boolean;
  arrayValue?: { values?: FirestoreRestValue[] };
}

interface FirestoreRestDoc {
  fields?: Record<string, FirestoreRestValue>;
}

interface PriorProjectSceneRecord {
  clipId: string;
  sceneNumber: number;
  title: string;
  scenePrompt: string;
  editInstruction: string;
  characterNames: string[];
  status: string;
  videoUrl: string;
}

interface ProjectPriorScenesBundle {
  projectId: string;
  projectTitle: string;
  projectDescription: string;
  visualPreset: string;
  allClipIds: string[];
  priorClips: PriorProjectSceneRecord[];
}

interface ProjectSceneContinuityContext {
  sameLocationAsPrior: boolean;
  matchedPriorSceneLabel: string;
  promptBlock: string;
  visualReferenceFrame: ResolvedRefImage | null;
  visualReferenceLabel: string;
}

const RECENT_PROJECT_TITLE_CACHE = new Map<string, { projectId: string; expiresAt: number }>();
const PROJECT_TITLE_CACHE_TTL_MS = 30 * 60_000;

function parseProjectClipFromFileKey(
  fileKey: string
): { projectId: string; clipId: string } | null {
  const match = String(fileKey || '').match(/^(proj_[0-9]+)_(clip_[0-9]+)(?:_v[0-9]+)?$/);
  if (!match) return null;
  return { projectId: match[1], clipId: match[2] };
}

function fsString(fields: Record<string, FirestoreRestValue> | undefined, key: string): string {
  return typeof fields?.[key]?.stringValue === 'string' ? fields[key].stringValue! : '';
}

function fsInteger(fields: Record<string, FirestoreRestValue> | undefined, key: string): number {
  const raw = fields?.[key];
  if (!raw) return 0;
  if (typeof raw.integerValue === 'string') {
    const n = Number.parseInt(raw.integerValue, 10);
    return Number.isFinite(n) ? n : 0;
  }
  if (typeof raw.doubleValue === 'number' && Number.isFinite(raw.doubleValue)) {
    return Math.round(raw.doubleValue);
  }
  return 0;
}

function fsStringArray(
  fields: Record<string, FirestoreRestValue> | undefined,
  key: string
): string[] {
  const values = fields?.[key]?.arrayValue?.values;
  if (!Array.isArray(values)) return [];
  return values
    .map((v) => (typeof v?.stringValue === 'string' ? v.stringValue : ''))
    .filter((s) => s.length > 0);
}

function cacheProjectTitleToId(projectTitle: string, projectId: string): void {
  const key = projectTitle.trim().toLowerCase();
  if (!key || !projectId) return;
  if (RECENT_PROJECT_TITLE_CACHE.size >= 100) {
    const oldestKey = RECENT_PROJECT_TITLE_CACHE.keys().next().value;
    if (oldestKey) RECENT_PROJECT_TITLE_CACHE.delete(oldestKey);
  }
  RECENT_PROJECT_TITLE_CACHE.set(key, {
    projectId,
    expiresAt: Date.now() + PROJECT_TITLE_CACHE_TTL_MS,
  });
}

async function fetchFirestoreDocumentRest(
  relativeDocPath: string,
  idToken: string
): Promise<FirestoreRestDoc | null> {
  try {
    const dbId = firebaseConfig.firestoreDatabaseId || '(default)';
    const apiKeyParam = firebaseConfig.apiKey
      ? `?key=${encodeURIComponent(firebaseConfig.apiKey)}`
      : '';
    const encodedPath = relativeDocPath
      .split('/')
      .filter(Boolean)
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      firebaseConfig.projectId
    )}/databases/${encodeURIComponent(dbId)}/documents/${encodedPath}${apiKeyParam}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${idToken}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    return (await res.json()) as FirestoreRestDoc;
  } catch {
    return null;
  }
}

async function fetchProjectWithPriorClips(params: {
  projectId: string;
  currentClipId?: string;
  currentSceneTitle?: string;
  idToken: string;
  maxPriorClips?: number;
}): Promise<ProjectPriorScenesBundle | null> {
  const { projectId, currentClipId = '', currentSceneTitle = '', idToken, maxPriorClips = 5 } =
    params;
  if (!/^proj_[0-9]+$/.test(projectId)) return null;

  const projectDoc = await fetchFirestoreDocumentRest(
    `studios/hhh-main/projects/${projectId}`,
    idToken
  );
  if (!projectDoc?.fields) return null;

  const projectTitle = fsString(projectDoc.fields, 'title');
  const projectDescription = fsString(projectDoc.fields, 'description');
  const visualPreset = fsString(projectDoc.fields, 'visualPreset');
  const allClipIds = fsStringArray(projectDoc.fields, 'clipIds').filter((id) =>
    /^clip_[0-9]+$/.test(id)
  );
  if (projectTitle) {
    cacheProjectTitleToId(projectTitle, projectId);
  }
  if (allClipIds.length === 0) {
    return {
      projectId,
      projectTitle,
      projectDescription,
      visualPreset,
      allClipIds,
      priorClips: [],
    };
  }

  let candidateEntries: Array<{ clipId: string; sceneNumber: number }>;
  if (currentClipId) {
    const idx = allClipIds.indexOf(currentClipId);
    const precedingIds =
      idx >= 0 ? allClipIds.slice(0, idx) : allClipIds.filter((id) => id !== currentClipId);
    candidateEntries = precedingIds.map((clipId, i) => ({ clipId, sceneNumber: i + 1 }));
  } else {
    candidateEntries = allClipIds.map((clipId, i) => ({ clipId, sceneNumber: i + 1 }));
  }

  if (candidateEntries.length === 0) {
    return {
      projectId,
      projectTitle,
      projectDescription,
      visualPreset,
      allClipIds,
      priorClips: [],
    };
  }

  // Keep Scene 1 (establishing setting) + the most recent preceding clips within bounded Firestore reads.
  const boundedEntries =
    candidateEntries.length <= maxPriorClips
      ? candidateEntries
      : [candidateEntries[0], ...candidateEntries.slice(-(maxPriorClips - 1))];

  const clipDocs = await Promise.all(
    boundedEntries.map(async (entry) => {
      const doc = await fetchFirestoreDocumentRest(
        `studios/hhh-main/projects/${projectId}/clips/${entry.clipId}`,
        idToken
      );
      if (!doc?.fields) return null;
      const title = fsString(doc.fields, 'title');
      const scenePrompt = fsString(doc.fields, 'scenePrompt').trim();
      const editInstruction = fsString(doc.fields, 'editInstruction').trim();
      const characterNames = fsStringArray(doc.fields, 'characterNames');
      const status = fsString(doc.fields, 'status');
      const videoUrl = fsString(doc.fields, 'videoUrl');
      return {
        clipId: entry.clipId,
        sceneNumber: entry.sceneNumber,
        title: title || `Scene ${entry.sceneNumber}`,
        scenePrompt,
        editInstruction,
        characterNames,
        status,
        videoUrl,
      } satisfies PriorProjectSceneRecord;
    })
  );

  let priorClips = clipDocs.filter(
    (c): c is PriorProjectSceneRecord =>
      Boolean(c && (c.scenePrompt.length > 0 || (c.status === 'completed' && c.videoUrl)))
  );

  // When called without a clipId (e.g. flow-agent), slice to scenes strictly before the active scene title if matched.
  if (!currentClipId && currentSceneTitle.trim()) {
    const targetNorm = currentSceneTitle.trim().toLowerCase();
    const matchIdx = priorClips.findIndex((c) => c.title.trim().toLowerCase() === targetNorm);
    if (matchIdx >= 0) {
      priorClips = priorClips.slice(0, matchIdx);
    }
  }

  return {
    projectId,
    projectTitle,
    projectDescription,
    visualPreset,
    allClipIds,
    priorClips,
  };
}

async function findProjectIdByTitleAndHints(params: {
  projectTitle: string;
  existingSceneTitles?: string[];
  idToken: string;
}): Promise<string | null> {
  const normTitle = params.projectTitle.trim().toLowerCase();
  if (!normTitle) return null;

  const cached = RECENT_PROJECT_TITLE_CACHE.get(normTitle);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.projectId;
  }

  const studioDoc = await fetchFirestoreDocumentRest('studios/hhh-main', params.idToken);
  const latestSeq = fsInteger(studioDoc?.fields, 'latestProjectSeq');
  if (latestSeq <= 0) return null;

  const startSeq = Math.max(1, latestSeq - 15);
  const candidateIds: string[] = [];
  for (let seq = latestSeq; seq >= startSeq; seq -= 1) {
    candidateIds.push(`proj_${seq}`);
  }

  const targetSceneCount = Array.isArray(params.existingSceneTitles)
    ? params.existingSceneTitles.length
    : 0;
  const docs = await Promise.all(
    candidateIds.map(async (projId) => {
      const doc = await fetchFirestoreDocumentRest(
        `studios/hhh-main/projects/${projId}`,
        params.idToken
      );
      if (!doc?.fields) return null;
      const title = fsString(doc.fields, 'title').trim();
      const clipIds = fsStringArray(doc.fields, 'clipIds');
      if (title) cacheProjectTitleToId(title, projId);
      return { projId, titleLower: title.toLowerCase(), clipCount: clipIds.length };
    })
  );

  const matches = docs.filter(
    (d): d is { projId: string; titleLower: string; clipCount: number } =>
      Boolean(d && d.titleLower === normTitle)
  );
  if (matches.length === 0) return null;
  if (matches.length === 1 || targetSceneCount === 0) return matches[0].projId;

  matches.sort(
    (a, b) =>
      Math.abs(a.clipCount - targetSceneCount) - Math.abs(b.clipCount - targetSceneCount)
  );
  return matches[0].projId;
}

function resolveLocalClipVideoPath(
  projectId: string,
  clipId: string,
  videoUrl: string
): string | null {
  try {
    const streamMatch = String(videoUrl || '').match(/\/api\/videos\/stream\/([a-zA-Z0-9_-]+)/);
    if (streamMatch) {
      const candidate = path.resolve(GENERATED_VIDEOS_DIR, `${streamMatch[1]}.mp4`);
      if (
        candidate.startsWith(GENERATED_VIDEOS_DIR + path.sep) &&
        fs.existsSync(candidate) &&
        fs.statSync(candidate).size > 1024
      ) {
        return candidate;
      }
    }

    if (!fs.existsSync(GENERATED_VIDEOS_DIR)) return null;
    const prefix = `${projectId}_${clipId}`;
    const files = fs.readdirSync(GENERATED_VIDEOS_DIR);
    let bestPath: string | null = null;
    let bestVersion = -1;
    for (const file of files) {
      if (!file.endsWith('.mp4')) continue;
      if (file === `${prefix}.mp4`) {
        if (bestVersion < 0) {
          const full = path.resolve(GENERATED_VIDEOS_DIR, file);
          if (full.startsWith(GENERATED_VIDEOS_DIR + path.sep) && fs.statSync(full).size > 1024) {
            bestVersion = 0;
            bestPath = full;
          }
        }
        continue;
      }
      const revMatch = file.match(new RegExp(`^${prefix}_v([0-9]+)\\.mp4$`));
      if (revMatch) {
        const rev = Number.parseInt(revMatch[1], 10);
        if (Number.isFinite(rev) && rev > bestVersion) {
          const full = path.resolve(GENERATED_VIDEOS_DIR, file);
          if (full.startsWith(GENERATED_VIDEOS_DIR + path.sep) && fs.statSync(full).size > 1024) {
            bestVersion = rev;
            bestPath = full;
          }
        }
      }
    }
    return bestPath;
  } catch {
    return null;
  }
}

async function extractClosingFrameFromVideo(videoPath: string): Promise<ResolvedRefImage | null> {
  const token = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const tmpFramePath = path.resolve(GENERATED_VIDEOS_DIR, `cont_frame_${token}.jpg`);
  if (!tmpFramePath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) return null;

  try {
    try {
      await execFileAsync(
        FFMPEG_BIN,
        [
          '-y',
          '-sseof',
          '-0.35',
          '-i',
          videoPath,
          '-frames:v',
          '1',
          '-vf',
          "scale='min(1280,iw)':-2",
          '-q:v',
          '3',
          tmpFramePath,
        ],
        { timeout: 15000 }
      );
    } catch {
      // Fallback for very short clips: grab first frame
      await execFileAsync(
        FFMPEG_BIN,
        [
          '-y',
          '-i',
          videoPath,
          '-frames:v',
          '1',
          '-vf',
          "scale='min(1280,iw)':-2",
          '-q:v',
          '3',
          tmpFramePath,
        ],
        { timeout: 15000 }
      );
    }

    if (!fs.existsSync(tmpFramePath)) return null;
    const buf = fs.readFileSync(tmpFramePath);
    if (buf.length < 512) return null;
    return {
      mimeType: 'image/jpeg',
      data: buf.toString('base64'),
    };
  } catch {
    return null;
  } finally {
    if (fs.existsSync(tmpFramePath)) {
      try {
        fs.unlinkSync(tmpFramePath);
      } catch {
        // Ignore temp frame cleanup errors
      }
    }
  }
}

async function buildProjectSceneContinuityContext(params: {
  ai: GoogleGenAI;
  projectId: string;
  currentClipId: string;
  idToken: string;
  currentTitle: string;
  currentScenePrompt: string;
  selectedCharacterNames: string[];
}): Promise<ProjectSceneContinuityContext | null> {
  try {
    const bundle = await fetchProjectWithPriorClips({
      projectId: params.projectId,
      currentClipId: params.currentClipId,
      idToken: params.idToken,
      maxPriorClips: 5,
    });
    if (!bundle || bundle.priorClips.length === 0) return null;

    // Extract closing visual frame from the most recent completed prior scene (and Scene 1 if different)
    const completedPrior = bundle.priorClips.filter((c) => c.status === 'completed' || c.videoUrl);
    const immediatePriorWithVideo =
      completedPrior.length > 0 ? completedPrior[completedPrior.length - 1] : null;
    const establishingPriorWithVideo =
      completedPrior.length > 1 && completedPrior[0].clipId !== immediatePriorWithVideo?.clipId
        ? completedPrior[0]
        : null;

    const extractedFrames: Array<{ clip: PriorProjectSceneRecord; frame: ResolvedRefImage }> = [];
    for (const candidateClip of [immediatePriorWithVideo, establishingPriorWithVideo]) {
      if (!candidateClip) continue;
      const localPath = resolveLocalClipVideoPath(
        params.projectId,
        candidateClip.clipId,
        candidateClip.videoUrl
      );
      if (!localPath) continue;
      const frame = await extractClosingFrameFromVideo(localPath);
      if (frame) {
        extractedFrames.push({ clip: candidateClip, frame });
      }
    }

    const priorScenesText = bundle.priorClips
      .map((c) => {
        const charsLabel =
          c.characterNames.length > 0 ? c.characterNames.join(', ') : 'None (no catalog characters)';
        const editNote = c.editInstruction ? ` | Last Visual Edit: ${c.editInstruction.slice(0, 220)}` : '';
        return `Scene ${c.sceneNumber} ("${c.title}") [Catalog Characters: ${charsLabel}]: ${c.scenePrompt.slice(
          0,
          700
        )}${editNote}`;
      })
      .join('\n\n');

    const selectedLowerSet = new Set(
      params.selectedCharacterNames.map((n) => n.trim().toLowerCase()).filter(Boolean)
    );
    const selectedCharsLabel =
      params.selectedCharacterNames.length > 0
        ? params.selectedCharacterNames.join(', ')
        : 'NONE (0 catalog characters selected — strictly DO NOT insert any catalog saint/acharya from earlier scenes)';

    const frameDescriptions = extractedFrames
      .map(
        (entry, idx) =>
          `ATTACHED FRAME ${idx + 1}: Closing frame from Scene ${entry.clip.sceneNumber} ("${entry.clip.title}") [Catalog Characters in that scene: ${
            entry.clip.characterNames.length > 0 ? entry.clip.characterNames.join(', ') : 'None'
          }].`
      )
      .join('\n');

    const continuityInput: Array<
      { type: 'image'; mime_type: string; data: string } | { type: 'text'; text: string }
    > = [
      ...extractedFrames.map((entry) => ({
        type: 'image' as const,
        mime_type: entry.frame.mimeType,
        data: entry.frame.data,
      })),
      {
        type: 'text',
        text: `PROJECT: "${bundle.projectTitle || params.projectId}"${
          bundle.projectDescription ? ` — ${bundle.projectDescription.slice(0, 300)}` : ''
        }

${frameDescriptions ? `${frameDescriptions}\n\n` : ''}PREVIOUS SCENES IN THIS PROJECT (CHRONOLOGICAL ORDER):
${priorScenesText}

NEW SCENE TO GENERATE NOW:
- Title: "${params.currentTitle}"
- Selected Catalog Characters for THIS New Scene: ${selectedCharsLabel}
- New Scene Prompt: ${params.currentScenePrompt}

Analyze the previous scene(s)${
          extractedFrames.length > 0 ? ' and attached closing frame(s)' : ''
        } to determine exact visual & spatial continuity to transfer into this new scene. Respond in strict JSON.`,
      },
    ];

    const interaction = await params.ai.interactions.create({
      model: 'gemini-helium',
      store: false,
      system_instruction: `You are a film continuity supervisor for multi-scene Hindu Heritage Hall historical/devotional films.
Your job is to extract concrete visual continuity facts from previous scenes in the SAME project so the new scene looks like it was filmed on the exact same set with consistent spatial blocking.

CRITICAL RULES:
1. LOCATION CHECK: Set "sameLocationAsPrior" to true when the new scene continues in or cuts within the same physical setting as a prior scene (or omits location details implying it stays in the same place). Set it to false ONLY if the new scene clearly moves to a completely different physical setting (e.g., temple courtyard -> distant riverside at night).
2. BACKGROUND & LIGHTING CONTINUITY: Extract exact observable architectural details (carved stone pillars, mandapam steps, floor stone/color, temple walls/gopuram, foliage, sky/time of day, golden morning sun direction vs warm oil-lamp glow, color palette, lens/film look) from BOTH the attached prior frame(s) and prior prompts.
3. SPATIAL PLACEMENT & BLOCKING: Preserve screen-left / screen-center / screen-right geography, foreground vs background depth, elevation (steps/platform vs courtyard floor), camera axis/eyelines, and facing directions so cuts feel cohesive (e.g. "potters remain on camera-left, elderly man with walking stick and young boy remain on camera-right looking up toward the elevated temple steps").
4. STRICT CATALOG CHARACTER DISCIPLINE (NON-NEGOTIABLE): Look carefully at "Selected Catalog Characters for THIS New Scene". If it says NONE (0 catalog characters selected), NEVER mention, place, or carry over any catalog saint/acharya/hero from earlier scenes into your continuity output — carry over ONLY the shared background architecture, lighting, props, and recurring non-catalog crowd/villagers/devotees relevant to the new scene. If specific catalog characters ARE selected, carry over their established spatial side/position if they appeared before, without adding unselected catalog characters.
5. Keep every text field concise, concrete, and directly usable by a video generation model (no meta commentary).`,
      input: continuityInput,
      generation_config: {
        thinking_level: 'low',
      },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            sameLocationAsPrior: { type: 'boolean' },
            carryVisualReferenceFrame: { type: 'boolean' },
            backgroundAndLightingContinuity: { type: 'string' },
            spatialPlacementAndBlocking: { type: 'string' },
            recurringCrowdAndPropContinuity: { type: 'string' },
          },
          required: [
            'sameLocationAsPrior',
            'carryVisualReferenceFrame',
            'backgroundAndLightingContinuity',
            'spatialPlacementAndBlocking',
            'recurringCrowdAndPropContinuity',
          ],
        },
      },
    });

    let rawJson = typeof interaction.output_text === 'string' ? interaction.output_text : '';
    if (!rawJson.trim() && Array.isArray((interaction as { steps?: unknown[] }).steps)) {
      const steps = (
        interaction as { steps?: Array<{ content?: Array<{ type?: string; text?: string }> }> }
      ).steps!;
      for (let i = steps.length - 1; i >= 0; i -= 1) {
        const content = steps[i]?.content;
        if (Array.isArray(content)) {
          const joined = content
            .filter((c) => c?.type === 'text' && typeof c.text === 'string')
            .map((c) => c.text || '')
            .join('');
          if (joined.trim()) {
            rawJson = joined;
            break;
          }
        }
      }
    }

    const cleaned = rawJson
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    if (!cleaned) return null;

    const parsed = JSON.parse(cleaned) as {
      sameLocationAsPrior?: boolean;
      carryVisualReferenceFrame?: boolean;
      backgroundAndLightingContinuity?: string;
      spatialPlacementAndBlocking?: string;
      recurringCrowdAndPropContinuity?: string;
    };

    const sameLocation = Boolean(parsed.sameLocationAsPrior);
    const bgContinuity = (parsed.backgroundAndLightingContinuity || '').trim().slice(0, 650);
    const spatialContinuity = (parsed.spatialPlacementAndBlocking || '').trim().slice(0, 650);
    const crowdPropContinuity = (parsed.recurringCrowdAndPropContinuity || '').trim().slice(0, 450);

    if (!bgContinuity && !spatialContinuity && !crowdPropContinuity) return null;

    const immediateEntry = extractedFrames[0] || null;
    const matchedPriorScene = immediateEntry?.clip || bundle.priorClips[bundle.priorClips.length - 1];
    const matchedLabel = `Scene ${matchedPriorScene.sceneNumber} ("${matchedPriorScene.title}")`;

    // Hard safety guard: never attach a raw prior frame to image/video generation if that frame
    // contained a catalog character who is NOT selected in the new scene (prevents character leakage).
    let visualReferenceFrame: ResolvedRefImage | null = null;
    let visualReferenceLabel = '';
    if (immediateEntry && sameLocation && Boolean(parsed.carryVisualReferenceFrame)) {
      const priorHasExcludedCatalogChar = immediateEntry.clip.characterNames.some(
        (name) => !selectedLowerSet.has(name.trim().toLowerCase())
      );
      if (!priorHasExcludedCatalogChar) {
        visualReferenceFrame = immediateEntry.frame;
        visualReferenceLabel = matchedLabel;
      }
    }

    const lines: string[] = [];
    if (bgContinuity) {
      lines.push(`- Background, Set & Lighting Continuity: ${bgContinuity}`);
    }
    if (spatialContinuity) {
      lines.push(`- Character & Group Spatial Placement / Blocking: ${spatialContinuity}`);
    }
    if (crowdPropContinuity) {
      lines.push(`- Recurring Crowd, Wardrobe & Prop Continuity: ${crowdPropContinuity}`);
    }

    const promptBlock = `PROJECT VISUAL & SPATIAL CONTINUITY (CARRIED FROM PRIOR ${
      bundle.priorClips.length === 1 ? 'SCENE' : `SCENES (UP TO ${matchedLabel})`
    } IN "${bundle.projectTitle || params.projectId}"):
${
  sameLocation
    ? '- SAME PHYSICAL SETTING: Maintain visual continuity with the established location, architecture, lighting direction, color palette, props, and left/right spatial placement below while smoothly advancing the camera/action for this new scene.'
    : '- NEW LOCATION IN SAME FILM: Respect the new setting described in the scene prompt while keeping overall cinematography, color tone, and any recurring character/prop continuity below.'
}
${lines.join('\n')}`;

    return {
      sameLocationAsPrior: sameLocation,
      matchedPriorSceneLabel: matchedLabel,
      promptBlock,
      visualReferenceFrame,
      visualReferenceLabel,
    };
  } catch (err) {
    console.warn(
      '[continuity] Cross-scene continuity synthesis skipped (non-fatal):',
      err instanceof Error ? err.message : err
    );
    return null;
  }
}

async function composeExactOpeningKeyframe(params: {
  imageAi: GoogleGenAI;
  referenceImages: Array<{
    image: ResolvedRefImage;
    name: string;
    lock: ReferenceImageFidelityLock | null;
  }>;
  aspectRatio: '16:9' | '9:16';
  isLoopClip: boolean;
  isPlainWhiteHoloBox?: boolean;
  holoboxShadowMode?: HoloBoxShadowMode;
  scenePrompt: string;
  presetGuide: string;
  continuityContext?: ProjectSceneContinuityContext | null;
  highQualityPro?: boolean;
}): Promise<ResolvedRefImage | null> {
  if (params.referenceImages.length === 0) return null;

  try {
    const parts: Array<{ inlineData: { mimeType: string; data: string } } | { text: string }> = [];
    const charLockLines: string[] = [];

    params.referenceImages.forEach((entry, idx) => {
      parts.push({
        inlineData: {
          mimeType: entry.image.mimeType,
          data: entry.image.data,
        },
      });
      const lock = entry.lock;
      charLockLines.push(
        `REFERENCE IMAGE #${idx + 1}: "${entry.name}" (ABSOLUTE PIXEL-FAITHFUL GROUND TRUTH):
- Preserve this EXACT person with ZERO changes to their face, eyes, eyebrows, nose, mouth, age, skin tone, hair/beard/headwear, and exact forehead markings/tilak.
- Preserve their EXACT visual rendering style${lock?.visualStyle ? ` (${lock.visualStyle})` : ''}, do NOT restyle into a different art medium.
- Preserve their EXACT clothing, colors, patterns, borders, draping, jewelry, and ornaments${lock?.attireAndJewelry ? `: ${lock.attireAndJewelry}` : ''}.
- MANDATORY HANDHELD OBJECT LOCK: ${lock?.handheldObjects || 'Keep every single item held in their hand(s) 100% identical in type, shape, material, color, size, and grip, NEVER remove, replace, morph, or add handheld objects.'}`
      );
    });

    const isPureWhiteHoloBox = Boolean(params.isLoopClip || params.isPlainWhiteHoloBox);
    const activeShadowMode = params.holoboxShadowMode ?? 'right';
    const continuityFrame =
      !isPureWhiteHoloBox ? params.continuityContext?.visualReferenceFrame || null : null;
    let continuityImageNote = '';
    if (continuityFrame) {
      const continuityIdx = params.referenceImages.length + 1;
      parts.push({
        inlineData: {
          mimeType: continuityFrame.mimeType,
          data: continuityFrame.data,
        },
      });
      continuityImageNote = `\n\nREFERENCE IMAGE #${continuityIdx}: PRIOR SCENE CONTINUITY FRAME (${
        params.continuityContext?.visualReferenceLabel || 'Previous Scene'
      } — SET, BACKGROUND, LIGHTING & SPATIAL PLACEMENT REFERENCE ONLY):
- Match the EXACT physical architecture, stone/pillar materials, floor, sky/time of day, lighting direction, color grading, background props, and left/right spatial placement of the environment/crowd from Reference Image #${continuityIdx}.
- Keep EVERY catalog character's face, attire, markings, and handheld objects 100% faithful to their dedicated character Reference Image(s) #1${
        params.referenceImages.length > 1 ? `–#${params.referenceImages.length}` : ''
      } above.`;
    }

    const continuityTextBlock =
      !isPureWhiteHoloBox && params.continuityContext?.promptBlock
        ? `\n\nSUBORDINATE SET CONTINUITY (USE ONLY FOR MATCHING ARCHITECTURE/LIGHTING WHERE CONSISTENT WITH THE APPROVED EXACT TEXT BELOW — NEVER ADD ANY CHARACTER, PERSON, OR PROP NOT WRITTEN IN THE APPROVED EXACT TEXT):\n${params.continuityContext.promptBlock}`
        : '';

    const promptText = isPureWhiteHoloBox
      ? `CREATE AN EXACT ${params.aspectRatio} FULL-BODY HOLOBOX TRANSPARENT-LCD KEYFRAME FROM THE REFERENCE IMAGE(S): ZERO IDENTITY OR PROP CHANGES ALLOWED.

${charLockLines.join('\n\n')}

${params.isLoopClip ? '' : `APPROVED EXACT SCENE TEXT (LITERAL EXECUTION LOCK — RENDER ONLY WHAT IS WRITTEN HERE + ATTACHED REFERENCE CHARACTERS):\n${params.scenePrompt}\n\n`}MANDATORY HOLOBOX TRANSPARENT-LCD FRAME REQUIREMENTS (CRITICAL: DO NOT VIOLATE):
- Copy the EXACT person(s) pixel-faithfully: identical face, identical wide-open attentive eyes looking straight at the camera, identical hair/beard/headwear, identical forehead tilak/markings, identical garments and colors, AND identical handheld object(s) held in the exact same hand(s) with zero alteration.
- COMPLETE FULL BODY INSIDE SAFE MARGINS: Show 100% of the figure from the very top of the head/turban all the way down to BOTH COMPLETE FEET/TOES (or complete seated knees and robes) completely inside the frame with generous pure #FFFFFF white empty margin on ALL FOUR SIDES (at least 10% empty white on left and right, at least 7% empty white below the feet, and at least 6% empty white above the head). NEVER cut off feet at the bottom and NEVER let knees, robes, or elbows touch the left or right edges.
- ${buildHoloBoxLightingAndShadowPrompt(activeShadowMode)}`
      : `CREATE AN EXACT ${params.aspectRatio} OPENING FILM KEYFRAME PLACING ONLY THE EXACT CHARACTER(S) FROM THE REFERENCE IMAGE(S) INTO THIS EXACT SCENE.

ABSOLUTE IDENTITY & HANDHELD OBJECT LOCK (HIGHEST PRIORITY: NEVER DEVIATE):
${charLockLines.join('\n\n')}${continuityImageNote}${continuityTextBlock}

APPROVED EXACT SCENE TEXT (LITERAL EXECUTION LOCK — RENDER EXACTLY AND ONLY WHAT IS WRITTEN BELOW):
${params.scenePrompt}

ENVIRONMENT & LIGHTING DIRECTION (SUBORDINATE TO THE APPROVED EXACT SCENE TEXT — NEVER ALTER CHARACTERS OR ADD UNMENTIONED ELEMENTS):
${params.presetGuide}

STRICT LITERAL EXECUTION & NEGATIVE LOCK (NON-NEGOTIABLE):
- Render EXACTLY AND ONLY what is explicitly written in the APPROVED EXACT SCENE TEXT above and ONLY the attached selected Character Catalog reference(s).
- Every selected catalog character MUST look 100% identical to their attached reference image — exact same face, exact same age/skin tone, exact same hair/tilak/markings, exact same clothes/colors/jewelry, and EXACT SAME handheld object(s) in the exact same hand(s).
- STRICTLY FORBIDDEN: Do NOT invent, add, or substitute any unmentioned characters, extra saints/devotees/crowds, unrequested props, animals, text overlays, or extra objects that are NOT written in the APPROVED EXACT SCENE TEXT.
- NEVER redesign, re-illustrate, swap, drop, or morph anything a character is holding.
- Eyes must be naturally OPEN and alert (never closed unless explicitly requested in the exact text).`;

    parts.push({ text: promptText });

    // Pro 4K tier: compose a crisp 2K opening keyframe with gemini-nano-banana-3 first,
    // gracefully falling back to gemini-nano-banana-2.1 (1K) if unavailable.
    if (params.highQualityPro) {
      try {
        const interactionInput: Array<
          | { type: 'image'; mime_type: string; data: string }
          | { type: 'text'; text: string }
        > = parts.map((p) =>
          'inlineData' in p
            ? { type: 'image', mime_type: p.inlineData.mimeType, data: p.inlineData.data }
            : { type: 'text', text: p.text }
        );
        const proInteraction = (await params.imageAi.interactions.create({
          model: 'gemini-nano-banana-3',
          input: interactionInput,
          response_format: {
            type: 'image',
            aspect_ratio: params.aspectRatio,
            image_size: '2K',
          },
          store: false,
        })) as unknown as {
          output_image?: { data?: string; mime_type?: string };
          outputs?: Array<{ type?: string; data?: string; mime_type?: string }>;
          steps?: Array<{
            type?: string;
            content?: Array<{ type?: string; data?: string; mime_type?: string }>;
          }>;
        };
        if (proInteraction.output_image?.data) {
          return {
            mimeType: proInteraction.output_image.mime_type || 'image/png',
            data: proInteraction.output_image.data,
          };
        }
        for (const out of proInteraction.outputs ?? []) {
          if (out.type === 'image' && out.data) {
            return { mimeType: out.mime_type || 'image/png', data: out.data };
          }
        }
        for (const st of proInteraction.steps ?? []) {
          if (st.type === 'model_output') {
            for (const block of st.content ?? []) {
              if (block.type === 'image' && block.data) {
                return { mimeType: block.mime_type || 'image/png', data: block.data };
              }
            }
          }
        }
      } catch (proErr) {
        console.warn(
          'Pro 2K Stage 1 keyframe (gemini-nano-banana-3) unavailable, falling back to gemini-nano-banana-2.1:',
          proErr instanceof Error ? proErr.message : proErr
        );
      }
    }

    const response = await params.imageAi.models.generateContent({
      model: 'gemini-nano-banana-2.1',
      contents: { parts },
      config: {
        imageConfig: {
          aspectRatio: params.aspectRatio,
          imageSize: '1K',
        },
      },
    });

    for (const part of response.candidates?.[0]?.content?.parts ?? []) {
      if (part.inlineData?.data) {
        return {
          mimeType: part.inlineData.mimeType || 'image/png',
          data: part.inlineData.data,
        };
      }
    }
    return null;
  } catch (err) {
    console.warn(
      'Stage 1 opening keyframe composition skipped (falling back to direct reference conditioning):',
      err instanceof Error ? err.message : err
    );
    return null;
  }
}

const VISUAL_PRESET_DESCRIPTIONS: Record<string, string> = {
  holobox_pure_white:
    'HoloBox 3D transparent-LCD staging: 100% pure even #FFFFFF back wall (RGB 255,255,255, zero grey floor slab, zero back-wall shadows), overhead + 3/4 directional Rembrandt lighting sculpting rich deep 3D form shadows inside clothing folds and recessed contours, anchored by a tight dark contact shadow beneath the feet/base with soft feathered falloff extending horizontally toward the cabinet side and curving smoothly vertical, full head-to-feet figure centered inside >=10% safe margins.',
  sandstone_deepam_cinema:
    'Warm golden-hour South and North Indian carved sandstone architecture, soft brass deepam oil lamp illumination, natural cinematic depth of field, dignified reverent pacing, rich authentic handloom silk and cotton textures.',
  classical_illustrated_scroll:
    'Hand-crafted classical Indian heritage illustration style inspired by Tanjore and Chola mural artistry, warm mineral earth pigments, delicate gold leaf accents, expressive serene faces, clean storybook framing.',
  museum_documentary:
    'Curated architectural museum documentary cinematography inside the Hindu Heritage Hall, warm gallery lighting, crisp alabaster and granite stone details, calm educational camera movement.',
};

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '12mb' }));
  // AI-written text (guideline summaries, rewrites) can contain em dashes. The studio never shows them.
  app.set('json replacer', (_key: string, value: unknown) =>
    typeof value === 'string' && value.length < 20000 && value.includes('\u2014')
      ? value.replace(/\s*\u2014\s*/g, ', ')
      : value
  );
  app.use('/src/assets/images', express.static(path.resolve(__dirname, 'src/assets/images')));
  app.use('/assets', express.static(path.resolve(__dirname, 'public/assets')));

  // Health endpoint
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, service: 'hhh-video-studio' });
  });

  // 1. Pre-Check / Audit Scene Prompt against Strict Temple Guidelines
  app.post('/api/guardrails/audit', async (req: Request, res: Response) => {
    try {
      await verifyAuthorizedStudioCaller(req);
      const ai = getGenAIClient();
      const body = req.body as AuditRequestBody;
      const result = await runCuratorialGuardrailAudit(ai, body);
      res.json(result);
    } catch (err: unknown) {
      const { status, message } = formatGeminiRouteError(err, 'Audit failed.');
      res.status(status).json({ error: message });
    }
  });

  interface PortraitArchitectRequest {
    gender?: 'men' | 'women';
    name?: string;
    varna?: string;
    sampradaya?: string;
    yajnopavita?: string;
    adhoVastram?: string;
    uttariya?: string;
    vastram?: string;
    hairStyle?: string;
    ornaments?: string;
    posture?: string;
    characterDescription?: string;
    referenceImageDataUrl?: string;
    refinedPrompt?: string;
    isPoseVariation?: boolean;
    companionPoseTarget?: 'seated' | 'standing';
    holoboxShadowMode?: HoloBoxShadowMode;
  }

  interface PortraitArchitectResult {
    refinedPrompt: string;
    enforcedConstraints: string[];
    framingSummary: string;
  }

  function buildPortraitBackgroundLock(shadowMode: HoloBoxShadowMode): string {
    return `${buildHoloBoxLightingAndShadowPrompt(shadowMode)} Show the ENTIRE FULL BODY from top of head/turban to BOTH COMPLETE FEET (or complete seated knees/robes) cleanly centered with generous >=10% empty #FFFFFF white margin on ALL FOUR SIDES (never cut off feet at the bottom, never let knees or elbows touch the left/right edges).`;
  }

  const HARDCODED_REFERENCE_OBJECT_LOCK =
    "Preserve the character's exact facial identity and any handheld object(s) from the reference image (unless the selected posture explicitly specifies arms folded or empty hands). Always obey the CURRENT pose's selected hair/headwear, attire, and posture even when they differ from the reference image (e.g., adding or removing a turban between poses).";

  function resolveHardcodedMarkingRule(sampradaya?: string): string {
    const val = (sampradaya || '').trim();
    if (val.startsWith('Shaivite')) {
      return 'Apply ONLY traditional three horizontal ash lines (Tripundra Vibhuti) on the forehead, arms, and chest. Strictly prohibit any vertical tilak, U-shaped marks, or Vaishnava symbols.';
    }
    if (val.startsWith('Sri Vaishnavite')) {
      return 'Apply ONLY traditional white U-shaped clay mark with central red/yellow vertical line (Thiruman Sreechurnam) on the forehead, arms, and chest. Strictly prohibit any horizontal ash lines (Vibhuti) or Shaivite symbols.';
    }
    if (!val || val === 'None') {
      return 'Apply NO sectarian forehead or body markings: strictly zero horizontal ash lines (Vibhuti), zero vertical clay tilak (Thiruman), and zero sectarian symbols on forehead, neck, arms, or chest.';
    }
    return `Apply ONLY the exact custom sectarian/forehead marking specified: "${val}". Follow this specification verbatim without substituting Shaivite or Vaishnava defaults.`;
  }

  function resolveHardcodedAdhoVastramRule(adhoVastram?: string, fallbackVastram?: string): {
    label: string;
    directive: string;
  } {
    const val = (adhoVastram || fallbackVastram || '').trim();
    if (val.startsWith('Plain White Veshti')) {
      return {
        label: val,
        directive:
          'Drape a plain white unstitched Veshti as an unpleated straight ankle-length wrap around the waist and legs with strictly no decorative border.',
      };
    }
    if (val.startsWith('Panchakacham White with Thin Gold Zari Border')) {
      return {
        label: val,
        directive:
          'Drape the lower white cloth with a thin gold zari border in traditional 5-yard Panchakacham style (pleated and passed between the legs like loose trousers, tucked cleanly in front and rear pleats).',
      };
    }
    if (val.startsWith('Panchakacham White with Red/Maroon Temple Border')) {
      return {
        label: val,
        directive:
          'Drape the lower white cloth with a traditional red/maroon temple border in orthodox married householder Panchakacham style (pleated and passed between the legs like loose trousers, tucked cleanly in front and rear pleats).',
      };
    }
    if (val.startsWith('Saffron / Ochre Kashayam Lower Wrap')) {
      return {
        label: val,
        directive:
          'Drape the lower body in an unstitched deep saffron-ochre Kashayam cloth wrapped cleanly around the waist to ankle length.',
      };
    }
    if (val.startsWith('Stitched Full-Length Monastic / Heritage Robe')) {
      return {
        label: val,
        directive:
          'Dress the character in a dignified stitched full-length monastic/heritage robe (choga / gerua ochre-saffron robe) falling cleanly past the knees to the ankles and tied neatly at the waist with a wide matching cloth waist sash (cummerbund). Do NOT replace with an unstitched veshti or bare-chest wrap.',
      };
    }
    if (val.startsWith('Ramanuja White Ascetic Lower Wrap')) {
      return {
        label: val,
        directive:
          'Drape the lower body in a pure white unstitched ascetic monastic wrap in traditional Ramanuja / Acharya style.',
      };
    }
    if (val.startsWith('Kshatriya Dyed Silk Dhoti')) {
      return {
        label: val,
        directive:
          'Drape the lower body in a rich crimson and gold dyed silk pleated dhoti secured tightly at the waist with an ornate gold Kati-bandha waist belt.',
      };
    }
    if (val.startsWith('Vaishya Silk/Cotton Dhoti')) {
      return {
        label: val,
        directive:
          'Drape the lower body in a clean saffron or cream silk/cotton dhoti wrapped from waist to knee/ankle length and secured with a neat waist sash.',
      };
    }
    if (val.startsWith('Shudra Utility Lower Wrap')) {
      return {
        label: val,
        directive:
          'Drape the lower body in a coarse unbleached cotton knee-length utility dhoti tucked securely for active physical work.',
      };
    }
    if (val.startsWith('Madisar 9-Yard Saree')) {
      return {
        label: val,
        directive:
          'Drape a traditional female orthodox 9-yard Madisar saree passed between the legs with traditional rear pleats and modest upper drape.',
      };
    }
    if (val) {
      return {
        label: val,
        directive: `Render the exact custom lower garment / robe specified: "${val}". Follow this custom attire verbatim, do NOT replace it with a default veshti or unstitched cloth unless explicitly stated.`,
      };
    }
    return {
      label: 'Plain White Veshti',
      directive:
        'Drape a traditional unstitched white lower cloth cleanly around the waist and lower body.',
    };
  }

  function resolveHardcodedUttariyaRule(uttariya?: string): {
    label: string;
    directive: string;
  } {
    const val = (uttariya || '').trim();
    if (val.startsWith('Bare Chest')) {
      return {
        label: val,
        directive:
          'Keep the upper chest and torso completely bare with no upper cloth, shawl, or Angavastram (showing only the permitted Yajnopavita sacred thread if active).',
      };
    }
    if (val.startsWith('White Angavastram Folded Over Left Shoulder')) {
      return {
        label: val,
        directive:
          'Place a neatly folded narrow white cotton Angavastram cloth resting cleanly over the left shoulder.',
      };
    }
    if (val.startsWith('White Angavastram Draped Across Chest')) {
      return {
        label: val,
        directive:
          'Drape a loose matching white Angavastram cloth across the torso and over the left shoulder.',
      };
    }
    if (val.startsWith('Saffron / Ochre Kashayam Full Body Cloak')) {
      return {
        label: val,
        directive:
          'Drape the character in deep saffron-ochre unstitched robes (Kashayam) covering both the lower body and wrapped across the upper chest and left shoulder. Strictly hide any sacred thread under the robe.',
      };
    }
    if (val.startsWith('Stitched Long-Sleeve Gerua / Ochre Monastic Coat')) {
      return {
        label: val,
        directive:
          'Dress the upper body in a stitched long-sleeve saffron-ochre (gerua) monastic coat/robe (Swami Vivekananda Chicago style) with modest high/mandarin collar and wide matching cloth waist sash tied cleanly around the waist. Strictly hide any sacred thread underneath.',
      };
    }
    if (val.startsWith('Ramanuja White Yati Cloak')) {
      return {
        label: val,
        directive:
          "Drape the character in pure white unstitched monastic robes wrapped fully around the lower body and draped across the torso and left shoulder like an Acharya's cloak.",
      };
    }
    if (val.startsWith('Kshatriya Kavacha & Silk Sash')) {
      return {
        label: val,
        directive:
          'Equip the upper torso with traditional ornate metal/leather Kshatriya chest armor (Kavacha) paired with a flowing dyed silk shoulder sash.',
      };
    }
    if (val.startsWith('Kshatriya Bare Chest with Heavy Gold Necklaces')) {
      return {
        label: val,
        directive:
          'Keep the royal Kshatriya upper torso bare to clearly showcase layered heavy gold royal necklaces and the Yajnopavita.',
      };
    }
    if (val.startsWith('Simple Cotton Shoulder Towel / Shawl')) {
      return {
        label: val,
        directive:
          'Drape a simple utilitarian woven cotton shoulder towel or modest shawl loosely over one shoulder.',
      };
    }
    if (val) {
      return {
        label: val,
        directive: `Render the exact custom upper garment / robe / drape specified: "${val}". Follow this custom specification verbatim without overriding it with bare chest or default shawls.`,
      };
    }
    return {
      label: 'White Angavastram Folded Over Left Shoulder',
      directive: 'Render the exact selected upper-body drape cleanly and modestly.',
    };
  }

  function resolveHardcodedYajnopavitaRule(
    varna?: string,
    yajnopavita?: string,
    adhoVastram?: string,
    uttariya?: string
  ): {
    resolvedMaterial: string;
    directive: string;
  } {
    const rawYajno = (yajnopavita || 'Auto (Based on Varna & Marital/Ashrama Status)').trim();
    const isSannyasiKashayam =
      Boolean(adhoVastram && adhoVastram.includes('Saffron / Ochre Kashayam')) ||
      Boolean(uttariya && uttariya.includes('Saffron / Ochre Kashayam'));
    const isStitchedMonasticRobe =
      Boolean(adhoVastram && adhoVastram.includes('Stitched Full-Length Monastic')) ||
      Boolean(uttariya && uttariya.includes('Stitched Long-Sleeve Gerua'));

    if ((isSannyasiKashayam || isStitchedMonasticRobe) && rawYajno.startsWith('Auto')) {
      return {
        resolvedMaterial: isStitchedMonasticRobe
          ? 'Hidden Under Monastic Robe'
          : 'Hidden Under Sannyasi Kashayam Robe',
        directive:
          'Strictly hide any sacred thread under the monastic robe; no Yajnopavita thread may appear over the exterior of the robe.',
      };
    }

    let effective = rawYajno;
    if (effective.startsWith('Auto')) {
      if (adhoVastram && adhoVastram.includes('Madisar')) {
        effective = 'None (Sannyasi / Shudra / Secular)';
      } else if (varna === 'Brahmin') {
        effective =
          adhoVastram && adhoVastram.includes('Panchakacham')
            ? '6-Strand Cotton (Grihastha / Married Brahmin)'
            : '3-Strand Cotton (Brahmachari / Unmarried Brahmin)';
      } else if (varna === 'Kshatriya') {
        effective = 'Hemp / Linen Thread (Kshatriya)';
      } else if (varna === 'Vaishya') {
        effective = 'Wool Thread (Vaishya)';
      } else {
        effective = 'None (Sannyasi / Shudra / Secular)';
      }
    }

    if (effective.startsWith('3-Strand Cotton')) {
      return {
        resolvedMaterial: '3-Strand White Cotton Yajnopavita (Brahmachari)',
        directive:
          'Include a traditional 3-strand white cotton Yajnopavita (single Brahmachari sacred thread of three fine strands) draped cleanly across the left shoulder to the right waist.',
      };
    }
    if (effective.startsWith('6-Strand Cotton')) {
      return {
        resolvedMaterial: '6-Strand White Cotton Yajnopavita (Grihastha)',
        directive:
          'Include a traditional 6-strand white cotton Yajnopavita (paired Grihastha married Brahmin sacred thread of six strands) draped cleanly across the left shoulder to the right waist.',
      };
    }
    if (effective.startsWith('Hemp / Linen')) {
      return {
        resolvedMaterial: 'Hemp / Linen Yajnopavita (Kshatriya)',
        directive:
          'Include a traditional natural hemp/linen Yajnopavita (sacred thread) draped cleanly across the left shoulder to the right waist.',
      };
    }
    if (effective.startsWith('Wool')) {
      return {
        resolvedMaterial: 'Wool Yajnopavita (Vaishya)',
        directive:
          'Include a traditional natural wool Yajnopavita (sacred thread) draped cleanly across the left shoulder to the right waist.',
      };
    }
    if (effective.startsWith('None') || !effective) {
      return {
        resolvedMaterial: 'None (Excluded)',
        directive:
          'Strictly exclude Yajnopavita (sacred thread). Do NOT render any sacred thread across the shoulder or torso.',
      };
    }
    return {
      resolvedMaterial: effective,
      directive: `Follow the exact custom Yajnopavita specification: "${effective}".`,
    };
  }

  function resolveHairStyleRule(hairStyle?: string, isWomen = false): string {
    const val = (hairStyle || '').trim();
    if (!val) {
      return isWomen
        ? 'Long Braided Plait (Jada) with White Jasmine Flowers (Malli Poo).'
        : 'Natural traditional grooming matching the character description.';
    }
    if (val.startsWith('Wrapped Traditional Turban / Pagri')) {
      return 'Render a neat, dignified wrapped traditional Indian cloth turban (pagri, e.g., saffron-ochre or color noted in the description, classic Swami Vivekananda Chicago turban style) worn securely on the head, with a clean-shaven face unless facial hair is specified. Strictly DO NOT make the head bald/shaven and DO NOT omit the turban.';
    }
    if (val.startsWith('Short Natural Hair, Clean-Shaven Face')) {
      return 'Render natural short dark/black hair neatly groomed on the head with a completely clean-shaven face (NOT bald/shaven head, NO turban unless specified in description).';
    }
    if (val.startsWith('Short Natural Hair with Neat Moustache / Beard')) {
      return 'Render natural short groomed hair on the head paired with a neat traditional moustache/beard (NOT bald/shaven head).';
    }
    if (val.startsWith('Completely Shaven Head & Face')) {
      return 'Render a completely shaven head and clean-shaven face (Mundana strict Sannyasi monastic look, strictly zero hair and zero turban/headwear for THIS pose, even if the reference photo wears a turban).';
    }
    if (val.startsWith('Head Covered Modestly with Saree Pallu')) {
      return 'Drape the saree pallu modestly and gracefully over the top and back of the head covering the hair in traditional reverent style.';
    }
    return `Render the exact hair, headwear, and facial grooming specified for THIS pose: "${val}". Follow this specification verbatim, NEVER force a shaven head or "no turban" unless explicitly stated above.`;
  }

  function resolvePostureRule(posture?: string): string {
    const val = (posture || '').trim();
    if (!val) return 'Calm, symmetrical upright standing posture (Samabhanga).';
    if (val.startsWith('Arms Folded Across Chest')) {
      return 'Full-body upright composed standing posture with BOTH arms folded naturally and confidently across the chest (classic Swami Vivekananda 1893 Chicago portrait stance), calm dignified gaze forward, empty hands folded neatly over the robe.';
    }
    return `Render the exact posture, mudra, and hand placement specified for THIS pose: "${val}".`;
  }

  let cachedWomenSreechurnamImage: { mimeType: string; data: string } | null | undefined = undefined;
  function loadWomenSreechurnamReferenceImage(): { mimeType: string; data: string } | null {
    if (cachedWomenSreechurnamImage !== undefined) return cachedWomenSreechurnamImage;
    try {
      const refPath = path.resolve(
        __dirname,
        'public/assets/aistudio/thiruman_sreechurnam_6f99f33c.png'
      );
      if (fs.existsSync(refPath)) {
        cachedWomenSreechurnamImage = {
          mimeType: 'image/png',
          data: fs.readFileSync(refPath).toString('base64'),
        };
        return cachedWomenSreechurnamImage;
      }
    } catch {
      // Fallback to text-only constraint if asset cannot be read
    }
    cachedWomenSreechurnamImage = null;
    return null;
  }

  function isSriVaishnaviteWoman(gender?: string, sampradaya?: string): boolean {
    return gender === 'women' && (sampradaya || '').trim().startsWith('Sri Vaishnavite');
  }

  function resolveWomenMarkingRule(sampradaya?: string): string {
    const val = (sampradaya || '').trim();
    if (val.startsWith('Shaivite')) {
      return 'Apply ONLY traditional delicate horizontal sacred ash lines (Vibhuti) with a neat round red kumkum bindi on the forehead. Strictly prohibit any vertical Vaishnava Sreechurnam/Thiruman marks or bare-chest markings.';
    }
    if (val.startsWith('Sri Vaishnavite')) {
      return "Apply ONLY the exact traditional Sri Vaishnavite women's Sreechurnam strictly on the FOREHEAD ONLY: a small, crisp white clay shallow V-shaped chevron base centered right between the eyebrows, with a single slender deep crimson-red vertical tapered line (rounded teardrop bottom resting directly above the white V-chevron, tapering smoothly upward to a fine sharp point on the upper forehead). Strictly PROHIBIT tall white vertical U-shaped/Y-shaped side lines on the forehead, horizontal Vibhuti ash lines, or round bindis. Strictly FOREHEAD ONLY: strictly ZERO markings on the neck, arms, shoulders, chest, hands, or anywhere else on the body.";
    }
    if (val.startsWith('Traditional Kumkum')) {
      return 'Apply ONLY a traditional round red kumkum bindi cleanly centered on the forehead, with zero sectarian horizontal ash stripes or vertical clay U-shaped marks.';
    }
    if (!val || val === 'None') {
      return 'Apply NO forehead or sectarian markings: strictly zero bindi, zero kumkum, zero Vibhuti ash lines, and zero vertical tilak.';
    }
    return `Apply ONLY the exact custom forehead marking specified: "${val}". Follow this verbatim.`;
  }

  function resolveWomenSareeDrapeRule(adhoVastram?: string): {
    label: string;
    directive: string;
  } {
    const val = (adhoVastram || '').trim();
    if (val.startsWith('Madisar 9-Yard Saree, Iyer Style')) {
      return {
        label: val,
        directive:
          'Drape a traditional orthodox 9-yard Iyer Madisar saree passed between the legs with traditional pleated kacham tuck and the decorative pallu brought neatly over the right shoulder.',
      };
    }
    if (val.startsWith('Madisar 9-Yard Saree, Iyengar Style')) {
      return {
        label: val,
        directive:
          'Drape a traditional orthodox 9-yard Iyengar Madisar saree passed between the legs with traditional pleated kacham tuck and the decorative pallu brought neatly over the left shoulder.',
      };
    }
    if (val.startsWith('Kanjeevaram Silk Temple Saree')) {
      return {
        label: val,
        directive:
          'Drape a rich traditional 6-yard South Indian Kanjeevaram silk temple saree with authentic woven zari temple border and crisp ankle-length front pleats.',
      };
    }
    if (val.startsWith('Handloom Cotton Temple Saree')) {
      return {
        label: val,
        directive:
          'Drape a dignified traditional handloom cotton temple saree with a modest woven border and crisp neat pleats falling gracefully to the ankles.',
      };
    }
    if (val.startsWith('Saffron / Ochre Kashayam Ascetic Saree')) {
      return {
        label: val,
        directive:
          'Drape a modest unstitched deep saffron-ochre Kashayam ascetic saree cleanly around the body in traditional Sannyasini renunciate style with zero ornate zari.',
      };
    }
    if (val.startsWith('Pure White Ascetic / Scholar Saree')) {
      return {
        label: val,
        directive:
          'Drape a pure white unadorned handloom cotton saree cleanly and modestly around the body in traditional female ascetic or Vedic scholar style.',
      };
    }
    if (val.startsWith('Royal Dyed Silk Saree')) {
      return {
        label: val,
        directive:
          'Drape a regal crimson/gold dyed silk ceremonial saree with intricate gold zari brocade secured at the waist with a traditional gold Oddiyanam waist belt.',
      };
    }
    if (val.startsWith('Pattu Pavadai & Davani')) {
      return {
        label: val,
        directive:
          'Dress the character in a traditional South Indian silk Pattu Pavadai (long pleated silk skirt with woven zari border) paired with a matching Davani half-saree.',
      };
    }
    if (val.startsWith('Practical Utility Cotton Saree')) {
      return {
        label: val,
        directive:
          'Drape a practical coarse muted-tone handloom cotton saree tucked securely and modestly for active temple seva or daily work.',
      };
    }
    if (val) {
      return {
        label: val,
        directive: `Render the exact custom lower garment / saree specified: "${val}". Follow this custom attire verbatim.`,
      };
    }
    return {
      label: 'Kanjeevaram Silk Temple Saree',
      directive:
        'Drape a modest, culturally authentic traditional Indian temple saree cleanly around the body to ankle length.',
    };
  }

  function resolveWomenBlousePalluRule(uttariya?: string): {
    label: string;
    directive: string;
  } {
    const val = (uttariya || '').trim();
    if (val.startsWith('Traditional Fitted Short-Sleeve Blouse')) {
      return {
        label: val,
        directive:
          'Pair with a modest traditional fitted short-sleeve blouse and neatly pleated saree pallu pinned cleanly over the left shoulder.',
      };
    }
    if (val.startsWith('Traditional Elbow-Length Silk Blouse')) {
      return {
        label: val,
        directive:
          'Pair with a modest traditional elbow-length silk blouse and a broad open saree pallu draped gracefully across the chest and left shoulder.',
      };
    }
    if (val.startsWith('Madisar Pallu Wrapped Modestly')) {
      return {
        label: val,
        directive:
          'Wear a traditional fitted cotton/silk blouse with the 9-yard Madisar upper pallu wrapped modestly and securely across the torso and shoulder.',
      };
    }
    if (val.startsWith('Saffron / Ochre Full-Coverage Ascetic Pallu')) {
      return {
        label: val,
        directive:
          'Wrap the deep saffron-ochre ascetic pallu modestly and completely across the upper torso and shoulders over a simple modest blouse.',
      };
    }
    if (val.startsWith('Pure White Ascetic Full-Coverage Pallu')) {
      return {
        label: val,
        directive:
          'Wrap the pure white ascetic pallu modestly and completely across the upper torso and shoulders over a simple plain white blouse.',
      };
    }
    if (val.startsWith('Royal Embroidered Silk Blouse')) {
      return {
        label: val,
        directive:
          'Pair with a traditional embroidered royal silk blouse and an ornate silk Uttariya shawl draped gracefully across the shoulders and arms.',
      };
    }
    if (val.startsWith('Silk Pavadai Blouse + Davani')) {
      return {
        label: val,
        directive:
          'Pair with a matching silk Pavadai blouse and a pleated Davani half-saree draped diagonally across the chest and over the left shoulder.',
      };
    }
    if (val.startsWith('Simple Modest Cotton Blouse')) {
      return {
        label: val,
        directive:
          'Pair with a simple modest handloom cotton blouse with the saree pallu draped securely over the shoulder and tucked neatly at the waist.',
      };
    }
    if (val) {
      return {
        label: val,
        directive: `Render the exact custom upper garment / blouse / pallu specified: "${val}". Follow this custom specification verbatim.`,
      };
    }
    return {
      label: 'Traditional Fitted Short-Sleeve Blouse + Pleated Pallu Over Left Shoulder',
      directive:
        'Render a modest traditional Indian blouse with the saree pallu draped gracefully and respectfully across the upper torso and shoulder.',
    };
  }

  function resolveWomenAshramaRule(status?: string): {
    resolvedMaterial: string;
    directive: string;
  } {
    const val = (status || '').trim();
    if (val.startsWith('Sumangali')) {
      return {
        resolvedMaterial: val,
        directive:
          'Present as a dignified traditional married Indian woman (Sumangali) wearing traditional auspicious attire, mangalsutra/thali where appropriate, and strictly NO male Yajnopavita sacred thread.',
      };
    }
    if (val.startsWith('Brahmacharini')) {
      return {
        resolvedMaterial: val,
        directive:
          'Present as a graceful unmarried young woman or Vedic scholar (Brahmacharini) with dignified modest attire, zero mangalsutra, and strictly NO male Yajnopavita sacred thread.',
      };
    }
    if (val.startsWith('Royal Queen')) {
      return {
        resolvedMaterial: val,
        directive:
          'Present as a dignified royal Indian queen or Kshatriya matriarch with poised regal bearing, modest ceremonial attire, and strictly NO male Yajnopavita sacred thread.',
      };
    }
    if (val.startsWith('Sannyasini')) {
      return {
        resolvedMaterial: val,
        directive:
          'Present as a serene female renunciate saint (Sannyasini) in austere modest monastic drape with zero vanity ornamentation and strictly NO male Yajnopavita sacred thread.',
      };
    }
    if (val.startsWith('Senior Matriarch')) {
      return {
        resolvedMaterial: val,
        directive:
          'Present as a venerable senior orthodox Indian matriarch/elder in dignified minimalist attire with serene wisdom and strictly NO male Yajnopavita sacred thread.',
      };
    }
    if (val && !val.startsWith('Secular')) {
      return {
        resolvedMaterial: val,
        directive: `Present as a dignified Indian woman matching the custom role/status "${val}" in modest culturally authentic attire with strictly NO male Yajnopavita sacred thread.`,
      };
    }
    return {
      resolvedMaterial: val || 'Secular / Historical Figure',
      directive:
        'Present as a dignified traditional Indian woman in historically authentic modest heritage attire with strictly NO male Yajnopavita sacred thread.',
    };
  }

  function buildHardcodedConstraintsBlock(
    body: PortraitArchitectRequest,
    hasReferenceImage: boolean
  ): {
    markingRule: string;
    adhoVastramInfo: { label: string; directive: string };
    uttariyaInfo: { label: string; directive: string };
    yajnopavitaInfo: { resolvedMaterial: string; directive: string };
    enforcedBlock: string;
    enforcedList: string[];
  } {
    const isWomen = body.gender === 'women';
    const isZeroOrnaments = (body.ornaments || '').startsWith('None');
    const hairRule = resolveHairStyleRule(body.hairStyle, isWomen);
    const postureRule = resolvePostureRule(body.posture);
    const shadowMode = resolveHoloBoxShadowMode(body.holoboxShadowMode, undefined, 'right');
    const bgLock = buildPortraitBackgroundLock(shadowMode);

    if (isWomen) {
      const markingRule = resolveWomenMarkingRule(body.sampradaya);
      const adhoVastramInfo = resolveWomenSareeDrapeRule(body.adhoVastram);
      const uttariyaInfo = resolveWomenBlousePalluRule(body.uttariya);
      const yajnopavitaInfo = resolveWomenAshramaRule(body.yajnopavita);

      const enforcedList = [
        `HoloBox 3D Lighting & Shadow Lock: ${bgLock}`,
        'Subject Identity Lock: Traditional Indian woman, strictly modest temple-appropriate drape, zero facial hair, zero male Yajnopavita.',
        `Forehead & Sectarian Markings (${body.sampradaya || 'None'}): ${markingRule}`,
        `Traditional Status (${yajnopavitaInfo.resolvedMaterial}): ${yajnopavitaInfo.directive}`,
        `Saree / Primary Vastram (${adhoVastramInfo.label}): ${adhoVastramInfo.directive}`,
        `Blouse & Pallu (${uttariyaInfo.label}): ${uttariyaInfo.directive}`,
        `Hair & Headwear (This Pose): ${hairRule}`,
        `Abharana (Ornaments & Jewelry): ${body.ornaments || 'None (Completely unadorned, zero jewelry, zero bangles, zero gold)'}`,
        `Posture, Mudra & Hand Placement (This Pose): ${postureRule}`,
      ];
      if (hasReferenceImage) {
        enforcedList.splice(1, 0, `Reference Identity & Pose Lock: ${HARDCODED_REFERENCE_OBJECT_LOCK}`);
      }

      const enforcedBlock = [
        'MANDATORY HARDCODED GENERATION CONSTRAINTS (OBEY VERBATIM FOR THIS POSE):',
        `- HOLOBOX 3D LIGHTING & SHADOW LOCK: ${bgLock}`,
        ...(hasReferenceImage
          ? [`- REFERENCE IDENTITY & POSE LOCK: ${HARDCODED_REFERENCE_OBJECT_LOCK}`]
          : []),
        '- SUBJECT PRESENTATION: Depict a dignified traditional Indian woman in strictly modest heritage attire; strictly zero facial hair and strictly zero male Yajnopavita sacred thread.',
        `- FOREHEAD & SECTARIAN MARKING EXCLUSIVITY: ${markingRule}`,
        `- ASHRAMA / TRADITIONAL STATUS: ${yajnopavitaInfo.directive}`,
        `- SAREE / PRIMARY VASTRAM & DRAPE (${adhoVastramInfo.label}): ${adhoVastramInfo.directive}`,
        `- BLOUSE & PALLU / UPPER BODY DRAPE (${uttariyaInfo.label}): ${uttariyaInfo.directive}`,
        `- HAIR, HEADWEAR & FLORAL ADORNMENT (THIS POSE): ${hairRule}`,
        `- ABHARANA (ORNAMENTS, BANGLES & JEWELRY): ${body.ornaments || 'None (Completely unadorned, zero jewelry, zero bangles, zero gold)'}${
          isZeroOrnaments ? ' (strictly zero necklaces, zero malas, zero bangles, zero earrings, and zero gold jewelry).' : '.'
        }`,
        `- POSTURE, MUDRA & HAND PLACEMENT (THIS POSE): ${postureRule}`,
      ].join('\n');

      return {
        markingRule,
        adhoVastramInfo,
        uttariyaInfo,
        yajnopavitaInfo,
        enforcedBlock,
        enforcedList,
      };
    }

    const markingRule = resolveHardcodedMarkingRule(body.sampradaya);
    const adhoVastramInfo = resolveHardcodedAdhoVastramRule(body.adhoVastram, body.vastram);
    const uttariyaInfo = resolveHardcodedUttariyaRule(body.uttariya);
    const yajnopavitaInfo = resolveHardcodedYajnopavitaRule(
      body.varna,
      body.yajnopavita,
      body.adhoVastram,
      body.uttariya
    );

    const enforcedList = [
      `HoloBox 3D Lighting & Shadow Lock: ${bgLock}`,
      `Sectarian Markings (${body.sampradaya || 'None'}): ${markingRule}`,
      `Sacred Thread (${yajnopavitaInfo.resolvedMaterial}): ${yajnopavitaInfo.directive}`,
      `Adho-Vastram / Lower Body (${adhoVastramInfo.label}): ${adhoVastramInfo.directive}`,
      `Uttariya / Upper Body (${uttariyaInfo.label}): ${uttariyaInfo.directive}`,
      `Hair, Headwear & Facial Hair (This Pose): ${hairRule}`,
      `Abharana (Ornaments & Beads): ${body.ornaments || 'None (Completely unadorned body)'}`,
      `Posture, Mudra & Hand Placement (This Pose): ${postureRule}`,
    ];
    if (hasReferenceImage) {
      enforcedList.splice(1, 0, `Reference Identity & Pose Lock: ${HARDCODED_REFERENCE_OBJECT_LOCK}`);
    }

    const enforcedBlock = [
      'MANDATORY HARDCODED GENERATION CONSTRAINTS (OBEY VERBATIM FOR THIS POSE):',
      `- HOLOBOX 3D LIGHTING & SHADOW LOCK: ${bgLock}`,
      ...(hasReferenceImage
        ? [`- REFERENCE IDENTITY & POSE LOCK: ${HARDCODED_REFERENCE_OBJECT_LOCK}`]
        : []),
      `- SECTARIAN MARKING EXCLUSIVITY: ${markingRule}`,
      `- YAJNOPAVITA (SACRED THREAD & STRAND COUNT): ${yajnopavitaInfo.directive}`,
      `- ADHO-VASTRAM (LOWER BODY GARMENT & DRAPE: ${adhoVastramInfo.label}): ${adhoVastramInfo.directive}`,
      `- UTTARIYA (UPPER BODY TORSO & SHOULDER DRAPE: ${uttariyaInfo.label}): ${uttariyaInfo.directive}`,
      `- HAIR, HEADWEAR & FACIAL HAIR (THIS POSE): ${hairRule}`,
      `- ABHARANA (ORNAMENTS & BEADS): ${body.ornaments || 'None (Completely unadorned body)'}${
        isZeroOrnaments ? ' (strictly zero necklaces, malas, bracelets, rings, or gold jewelry).' : '.'
      }`,
      `- POSTURE, MUDRA & HAND PLACEMENT (THIS POSE): ${postureRule}`,
    ].join('\n');

    return {
      markingRule,
      adhoVastramInfo,
      uttariyaInfo,
      yajnopavitaInfo,
      enforcedBlock,
      enforcedList,
    };
  }

  function parseInlineDataUrl(dataUrl?: string): { mimeType: string; data: string } | null {
    if (!dataUrl || typeof dataUrl !== 'string') return null;
    const match = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/);
    if (!match) return null;
    const mimeType = match[1] === 'image/jpg' ? 'image/jpeg' : match[1];
    const data = match[2].replace(/\s+/g, '');
    if (!data || data.length > 10 * 1024 * 1024) return null;
    return { mimeType, data };
  }

  async function runPortraitPromptArchitect(
    textAi: GoogleGenAI,
    body: PortraitArchitectRequest
  ): Promise<PortraitArchitectResult> {
    const refImage = parseInlineDataUrl(body.referenceImageDataUrl);
    const hasReferenceImage = Boolean(refImage);
    const {
      markingRule,
      adhoVastramInfo,
      uttariyaInfo,
      yajnopavitaInfo,
      enforcedBlock,
      enforcedList,
    } = buildHardcodedConstraintsBlock(body, hasReferenceImage);

    const isWomen = body.gender === 'women';
    const portraitShadowMode = resolveHoloBoxShadowMode(body.holoboxShadowMode, undefined, 'right');
    const portraitBgLock = buildPortraitBackgroundLock(portraitShadowMode);
    const womenSreechurnamRef = isSriVaishnaviteWoman(body.gender, body.sampradaya)
      ? loadWomenSreechurnamReferenceImage()
      : null;

    const architectSystemInstruction = isWomen
      ? `You are Level 1 of a strict Two-Level AI Character Portrait Pipeline for the Hindu Heritage Hall at Livermore Shiva-Vishnu Temple.
Your job is to compile the structured dropdown classifications for a traditional Indian woman character, mandatory hardcoded iconographic constraints, optional reference image inspection, and the user's custom description into an ultra-precise, zero-ambiguity visual prompt for the Level 2 image generation/editing model.

ABSOLUTE NON-NEGOTIABLE RULES (NEVER VIOLATE REGARDLESS OF USER TEXT):
1. HOLOBOX 3D LIGHTING & SHADOW LOCK: ${portraitBgLock}
2. ${
          hasReferenceImage
            ? `REFERENCE IMAGE OBJECT LOCK (REFERENCE PHOTO IS ATTACHED): Carefully inspect the first attached image (Character Reference)! Identify EVERY exact object held in the character's hand(s) (e.g., garland, brass oil lamp, veena, tambura, palm-leaf manuscript, lotus, scripture) and explicitly describe it in detail so the Level 2 model obeys: "${HARDCODED_REFERENCE_OBJECT_LOCK}". Also obey any appearance edits requested in the custom description unless they conflict with the handheld object lock or hardcoded dropdown rules.`
            : 'NO REFERENCE PHOTO ATTACHED: Generate a clean full-body studio character sheet matching the posture and stance.'
        }
3. SUBJECT PRESENTATION: Depict a dignified, culturally authentic traditional Indian woman in strictly modest traditional temple/heritage attire (saree/pavadai + modest blouse + pallu), with zero facial hair and zero male Yajnopavita sacred thread.
4. FOREHEAD & SECTARIAN MARKING EXCLUSIVITY: ${markingRule}${
          womenSreechurnamRef
            ? " A second reference image (the exact Sri Vaishnavite women's Sreechurnam forehead reference) is attached: describe its EXACT geometry (small crisp white shallow V-chevron base right between the eyebrows with a single slender deep crimson-red vertical tapered line rising straight up the forehead from a slightly rounded teardrop base to a fine point, zero tall white U-arms) and explicitly enforce FOREHEAD ONLY with ZERO markings anywhere else on the body (none on neck, arms, shoulders, chest, or hands)."
            : ''
        }
5. ASHRAMA / TRADITIONAL STATUS: ${yajnopavitaInfo.directive}
6. SAREE / PRIMARY VASTRAM & DRAPE LOCK: ${adhoVastramInfo.label}: ${adhoVastramInfo.directive}
7. BLOUSE & PALLU / UPPER BODY DRAPE LOCK: ${uttariyaInfo.label}: ${uttariyaInfo.directive}
8. EXACT POSE & ATTIRE FIDELITY (HONOR CUSTOM VALUES VERBATIM: NEVER OVERRIDE WITH DEFAULTS):
   - Character Name: ${body.name || 'Heritage Character'}
   - Varna / Classification: ${body.varna || 'Brahmin'}
   - Hair Styling, Headwear & Floral Adornment (THIS POSE): ${resolveHairStyleRule(body.hairStyle, true)}
   - Abharana (Ornaments, Bangles & Jewelry): ${body.ornaments || 'None (Completely unadorned, zero jewelry, zero bangles, zero gold)'} (respect zero-gold or completely unadorned rules strictly)
   - Posture, Mudra & Hand Placement (THIS POSE): ${resolvePostureRule(body.posture)} (ensure full-body framing showing the full posture, mudra, and handheld reference item clearly on the pure #FFFFFF white backdrop)
   - POSE VARIATION RULE: Preserve the character's exact facial identity from the reference image, while strictly applying THIS pose's Hair/Headwear and Posture even if they differ from the reference image. NEVER invent or override hair, headwear, or attire with defaults that contradict the user's custom specification!
9. Output ONLY clean, concrete visual instructions inside "refinedPrompt" (170–330 words), translating every user description detail (age, facial features, expression, saree color/border, exact placements) into unambiguous 3D HoloBox studio lighting & photography direction.`
      : `You are Level 1 of a strict Two-Level AI Character Portrait Pipeline for the Hindu Heritage Hall at Livermore Shiva-Vishnu Temple.
Your job is to compile the structured dropdown classifications, mandatory hardcoded iconographic constraints, optional reference image inspection, and the user's custom description into an ultra-precise, zero-ambiguity visual prompt for the Level 2 image generation/editing model.

ABSOLUTE NON-NEGOTIABLE RULES (NEVER VIOLATE REGARDLESS OF USER TEXT):
1. HOLOBOX 3D LIGHTING & SHADOW LOCK: ${portraitBgLock}
2. ${
          hasReferenceImage
            ? `REFERENCE IMAGE OBJECT LOCK (REFERENCE PHOTO IS ATTACHED): Carefully inspect the attached reference image! Identify EVERY exact object held in the character's hand(s) (e.g., saffron tridanda flag, staff, scripture, instrument, tool) and explicitly describe it in detail so the Level 2 model obeys: "${HARDCODED_REFERENCE_OBJECT_LOCK}". Also obey any removals or appearance edits requested in the custom description unless they conflict with the handheld object lock or hardcoded dropdown rules.`
            : 'NO REFERENCE PHOTO ATTACHED: Generate a clean full-body studio character sheet matching the posture and stance.'
        }
3. SECTARIAN MARKING EXCLUSIVITY: ${markingRule}
   - When Sri Vaishnavite is selected: describe crisp vertical white clay U-shaped / Y-shaped Urdhva Pundra outer lines with a thin vertical bright red/vermilion central line (sreechurnam) cleanly placed on forehead, neck, chest, shoulders/arms, and abdomen as specified, with completely clean, smooth, natural bare skin between marks and zero horizontal streaks or smeared ash anywhere.
   - When Shaivite is selected: describe ONLY three crisp horizontal white sacred ash stripes (Tripundra Vibhuti) across forehead, arms, and chest, with zero vertical U-shaped marks or red vertical stripes.
4. YAJNOPAVITA RULE: ${yajnopavitaInfo.directive}
5. ADHO-VASTRAM (LOWER BODY GARMENT & DRAPE) LOCK: ${adhoVastramInfo.label}: ${adhoVastramInfo.directive}
6. UTTARIYA (UPPER BODY TORSO & SHOULDER DRAPE) LOCK: ${uttariyaInfo.label}: ${uttariyaInfo.directive}
7. EXACT POSE & ATTIRE FIDELITY (HONOR CUSTOM VALUES VERBATIM: NEVER OVERRIDE WITH DEFAULTS):
   - Character Name: ${body.name || 'Heritage Character'}
   - Varna / Classification: ${body.varna || 'Brahmin'}
   - Hair, Headwear & Facial Hair (THIS POSE): ${resolveHairStyleRule(body.hairStyle, false)}
   - Abharana (Ornaments & Beads): ${body.ornaments || 'None (Completely unadorned body)'} (respect zero-gold or completely unadorned rules strictly)
   - Posture, Mudra & Hand Placement (THIS POSE): ${resolvePostureRule(body.posture)} (ensure full-body framing showing the full posture, hand placement, and any handheld item clearly on the pure #FFFFFF white studio backdrop)
   - POSE VARIATION RULE: Preserve the character's exact facial identity from the reference image, while strictly applying THIS pose's Hair/Headwear and Posture even if they differ from the reference image (for example, rendering a turban in one pose and a shaven head in another pose of the same person). NEVER invent "shaven head" or "no turban" unless this pose explicitly selects shaven head!
8. Output ONLY clean, concrete visual instructions inside "refinedPrompt" (170–330 words), translating every user description detail (age, facial features, expression, robe/turban color, exact placements) into unambiguous studio photography direction.`;

    const userSpecText = isWomen
      ? `Compile the exact Level-2 visual prompt from these Women character parameters:
- Character Selection: Women (Traditional Indian Woman)
- Character Name: ${body.name || 'Heritage Character'}
- Varna / Social Classification: ${body.varna || 'Brahmin'}
- Sampradaya & Forehead Markings: ${body.sampradaya || 'None'}
- Ashrama / Traditional Status: ${yajnopavitaInfo.resolvedMaterial}
- Saree / Primary Vastram & Exact Drape: ${adhoVastramInfo.label} -> ${adhoVastramInfo.directive}
- Blouse & Pallu / Upper Body Drape: ${uttariyaInfo.label} -> ${uttariyaInfo.directive}
- Hair Styling & Floral Adornment: ${body.hairStyle || 'Long Braided Plait (Jada) with White Jasmine Flowers (Malli Poo)'}
- Abharana (Ornaments, Bangles & Jewelry): ${body.ornaments || 'None (Completely unadorned, zero jewelry, zero bangles, zero gold)'}
- Posture, Mudra & Hand Placement: ${body.posture || 'Samabhanga'}
- Custom Character Description: ${body.characterDescription?.trim() || 'No additional custom notes provided.'}
- Reference Image Attached: ${hasReferenceImage ? 'YES, Image 1 is the character & handheld-object reference.' : 'NO'}${
          womenSreechurnamRef
            ? '\n- Sreechurnam Forehead Reference Attached: YES, Image 2 is the EXACT mandatory Sri Vaishnavite women Sreechurnam forehead mark (apply ONLY on forehead, strictly zero markings anywhere else on the body).'
            : ''
        }

${enforcedBlock}`
      : `Compile the exact Level-2 visual prompt from these parameters:
- Character Name: ${body.name || 'Heritage Character'}
- Varna / Social Classification: ${body.varna || 'Brahmin'}
- Sampradaya (Sectarian Markings): ${body.sampradaya || 'None'}
- Yajnopavita (Sacred Thread & Strand Count): ${body.yajnopavita || 'Auto'} -> Resolved: ${yajnopavitaInfo.resolvedMaterial}
- Adho-Vastram (Lower Body Garment & Drape): ${adhoVastramInfo.label} -> ${adhoVastramInfo.directive}
- Uttariya (Upper Body Torso & Shoulder Drape): ${uttariyaInfo.label} -> ${uttariyaInfo.directive}
- Hair Styling, Shikha & Facial Hair: ${body.hairStyle || 'Clean-Shaven Head with Back Shikha'}
- Abharana (Ornaments, Beads & Tilak Placement): ${body.ornaments || 'None (Completely unadorned body)'}
- Posture, Mudra & Hand Placement: ${body.posture || 'Samabhanga'}
- Custom Character Description: ${body.characterDescription?.trim() || 'No additional custom notes provided.'}
- Reference Image Attached: ${hasReferenceImage ? 'YES, inspect attached reference image and lock exact handheld object(s).' : 'NO'}

${enforcedBlock}`;

    const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
    if (refImage) {
      parts.push({ inlineData: refImage });
    }
    if (womenSreechurnamRef) {
      parts.push({ inlineData: womenSreechurnamRef });
    }
    parts.push({ text: userSpecText });

    const architectResponse = await textAi.models.generateContent({
      model: 'gemini-4-neon',
      contents: { parts },
      config: {
        systemInstruction: architectSystemInstruction,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            refinedPrompt: {
              type: Type.STRING,
              description:
                'Complete, unambiguous visual prompt engineered for the Level 2 image generation/editing model.',
            },
            framingSummary: {
              type: Type.STRING,
              description:
                'Short 1-line summary (e.g., "Ramanujacharya · Brahmin · Sri Vaishnavite · Pure #FFFFFF White Backdrop · Reference Object Locked").',
            },
          },
          required: ['refinedPrompt', 'framingSummary'],
        },
      },
    });

    const parsed = JSON.parse((architectResponse.text ?? '{}').trim()) as Partial<PortraitArchitectResult>;
    if (!parsed.refinedPrompt || parsed.refinedPrompt.trim().length < 20) {
      throw new Error('Level 1 Prompt Architect failed to compile a valid image specification.');
    }

    // Deterministically append hardcoded non-negotiable rules so Level 2 ALWAYS receives them verbatim
    const finalCompiledPrompt = `${parsed.refinedPrompt.trim()}\n\n${enforcedBlock}`;

    return {
      refinedPrompt: finalCompiledPrompt,
      enforcedConstraints: enforcedList,
      framingSummary:
        parsed.framingSummary?.trim() ||
        `${body.name || body.varna || 'Character'} · ${body.sampradaya || 'None'} · Pure #FFFFFF White Backdrop`,
    };
  }

  const RESEARCH_VARNA_ENUM = ['Brahmin', 'Kshatriya', 'Vaishya', 'Shudra', 'Secular'];
  const RESEARCH_SAMPRADAYA_ENUM = [
    'Shaivite (Tripundra Vibhuti ONLY)',
    'Sri Vaishnavite (Thiruman Sreechurnam ONLY)',
    'None',
  ];
  const RESEARCH_YAJNOPAVITA_ENUM = [
    'Auto (Based on Varna & Marital/Ashrama Status)',
    '3-Strand Cotton (Brahmachari / Unmarried Brahmin)',
    '6-Strand Cotton (Grihastha / Married Brahmin)',
    'Hemp / Linen Thread (Kshatriya)',
    'Wool Thread (Vaishya)',
    'None (Sannyasi / Shudra / Secular)',
  ];
  const RESEARCH_ADHO_VASTRAM_ENUM = [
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
  ];
  const RESEARCH_UTTARIYA_ENUM = [
    'Bare Chest (Only Yajnopavita sacred thread visible across left shoulder)',
    'White Angavastram Folded Over Left Shoulder (Narrow folded cloth resting neatly over left shoulder)',
    'White Angavastram Draped Across Chest (Loose white cloth wrapped across torso and over left shoulder)',
    'Saffron / Ochre Kashayam Full Body Cloak (Large deep-orange robe covering torso, chest, and both/left shoulder)',
    'Stitched Long-Sleeve Gerua / Ochre Monastic Coat / Robe with Waist Sash (Vivekananda Style)',
    'Ramanuja White Yati Cloak (Large pure-white monastic cloth wrapped fully over torso and left shoulder)',
    'Kshatriya Kavacha & Silk Sash (Ornate metal/leather chest armor plate with silk shoulder scarf)',
    'Kshatriya Bare Chest with Heavy Gold Necklaces (Royal bare torso showcasing jewelry and Yajnopavita)',
    'Simple Cotton Shoulder Towel / Shawl (Utilitarian cloth draped loosely over one shoulder)',
  ];
  const RESEARCH_HAIR_STYLE_ENUM = [
    'Clean-Shaven Head with Back Shikha (Kudumi tuft tied in knot at crown/occiput, clean-shaven face)',
    'Shikha with Full Sage Beard & Moustache (Long white/dark beard, knotted hair tuft)',
    'Completely Shaven Head & Face (Mundana, strict Sannyasi / monk look, zero hair)',
    'Wrapped Traditional Turban / Pagri (Ochre / Saffron / White, e.g., Vivekananda Chicago Look)',
    'Short Natural Hair, Clean-Shaven Face',
    'Short Natural Hair with Neat Moustache / Beard',
    'Matted Jata Locks & Long Beard (Ascetic twisted locks piled high or flowing down)',
    'Royal Crown (Kirita) with Styled Moustache & Beard (Kshatriya warrior/king grooming)',
    'Tied Top-Knot (Jata-Makuta) with Clean-Shaven Face',
  ];
  const RESEARCH_ABHARANA_ENUM = [
    'Single-Strand Rudraksha Mala + Rudraksha Wristlets (Zero gold)',
    'Double-Strand Tulsi Mala (Tight neck choker + longer chest strand, zero gold)',
    'Heavy Royal Gold Set (Kirita crown, Makara Kundala earrings, Keyura armlets, Kankana bracelets, multi-layered Hara necklaces)',
    'Moderate Merchant Gold (Gold ear studs, thin gold chain, signet ring)',
    'None (Completely unadorned body)',
  ];
  const RESEARCH_POSTURE_ENUM = [
    'Padmasana (Cross-legged lotus seat, upright spine)',
    'Siddhasana / Sukhasana (Seated teaching posture)',
    'Samabhanga (Calm, symmetrical upright standing posture)',
    'Arms Folded Across Chest (Composed Standing, e.g., Vivekananda Chicago Pose)',
    'Veerasana / Tribhanga (Heroic warrior stance, weight shifted dynamically)',
    'Upadesha Mudra (Right hand raised in teaching gesture, left hand holding reference item)',
  ];

  const RESEARCH_WOMEN_SAMPRADAYA_ENUM = [
    'Shaivite (Vibhuti Horizontal Ash Lines + Kumkum Bindi ONLY)',
    'Sri Vaishnavite (Sreechurnam, Forehead ONLY, No Body Markings)',
    'Traditional Kumkum / Tilak Bindi Only',
    'None',
  ];
  const RESEARCH_WOMEN_ASHRAMA_ENUM = [
    'Sumangali / Married Householder (Traditional Mangalsutra & Kumkum)',
    'Brahmacharini / Unmarried Youth or Scholar',
    'Royal Queen / Kshatriya Matriarch',
    'Sannyasini / Ascetic Saint (Renunciate Devotee)',
    'Senior Matriarch / Orthodox Elder (Minimalist Attire)',
    'Secular / Historical Figure',
  ];
  const RESEARCH_WOMEN_SAREE_DRAPE_ENUM = [
    'Madisar 9-Yard Saree, Iyer Style (Pleated drape passed between legs, pallu over right shoulder)',
    'Madisar 9-Yard Saree, Iyengar Style (Pleated drape passed between legs, pallu over left shoulder)',
    'Kanjeevaram Silk Temple Saree (6-yard rich silk saree with woven zari temple border and front pleats)',
    'Handloom Cotton Temple Saree (Simple dignified cotton saree with modest traditional border)',
    'Saffron / Ochre Kashayam Ascetic Saree (Unstitched deep-orange Sannyasini drape)',
    'Pure White Ascetic / Scholar Saree (Simple unadorned pure white handloom drape)',
    'Royal Dyed Silk Saree with Zari Brocade & Gold Oddiyanam (Kshatriya Queen ceremonial drape)',
    'Pattu Pavadai & Davani (Traditional silk long skirt and half-saree for youth/young devotee)',
    'Practical Utility Cotton Saree (Coarse muted cotton tucked securely for temple seva or work)',
  ];
  const RESEARCH_WOMEN_BLOUSE_PALLU_ENUM = [
    'Traditional Fitted Short-Sleeve Blouse + Pleated Pallu Over Left Shoulder',
    'Traditional Elbow-Length Silk Blouse + Broad Pallu Draped Across Chest',
    'Madisar Pallu Wrapped Modestly Over Traditional Fitted Blouse',
    'Saffron / Ochre Full-Coverage Ascetic Pallu Wrapped Over Torso & Shoulders',
    'Pure White Ascetic Full-Coverage Pallu Wrapped Over Torso & Shoulders',
    'Royal Embroidered Silk Blouse + Ornate Silk Uttariya / Shawl Over Shoulders',
    'Silk Pavadai Blouse + Davani Half-Saree Draped Diagonally Across Chest & Left Shoulder',
    'Simple Modest Cotton Blouse + Utility Pallu Tucked Securely at Waist',
  ];
  const RESEARCH_WOMEN_HAIR_STYLE_ENUM = [
    'Long Braided Plait (Jada) with White Jasmine Flowers (Malli Poo)',
    'Andal Kondai (Traditional Tilted Side Bun Adorned with Garland / Flowers)',
    'Traditional Low Bun (Konda) with Fresh Jasmine Gajra',
    'Royal Crown (Kirita / Maang Tikka) with Ornate Jeweled Braid',
    'Simple Tied Low Bun (Unadorned Scholar / Ascetic Look, Zero Flowers)',
    'Flowing Unbound Natural Hair (Renunciate / Mystic Devotee Style)',
    'Head Covered Modestly with Saree Pallu / Veil',
  ];
  const RESEARCH_WOMEN_ABHARANA_ENUM = [
    'Traditional Temple Gold (Jhumka, Kasu/Manga Mala, Mangalsutra, Oddiyanam, Gold & Glass Bangles)',
    'Minimal Sattvic Ornaments (Small Gold Ear Studs, Thin Chain, Glass Bangles, Tulsi/Rudraksha Strand)',
    'Heavy Royal Queen Jewelry (Kirita / Maang Tikka, Layered Harams, Armlets, Waist Belt, Anklets)',
    'Ascetic Beads Only (Tulsi Mala or Rudraksha Mala, Zero Gold)',
    'None (Completely unadorned, zero jewelry, zero bangles, zero gold)',
  ];
  const RESEARCH_WOMEN_POSTURE_ENUM = [
    'Samabhanga (Calm, graceful upright standing posture with Anjali / Namaskara Mudra)',
    'Padmasana (Seated cross-legged lotus meditation posture, upright spine)',
    'Sukhasana / Teaching Seat (Seated gracefully in discourse, study, or musical devotion)',
    'Devotional Standing (Graceful standing holding garland, lamp, veena, manuscript, or reference item)',
    'Tribhanga / Graceful Temple Seva Stance (Gentle classical curve, poised movement)',
  ];

  // 2.0 AI Character Researcher (Google Search grounded lookup -> exact gender-aware dropdown auto-fill)
  app.post('/api/characters/research-profile', async (req: Request, res: Response) => {
    try {
      await verifyAuthorizedStudioCaller(req);
      const ai = getGenAIClient();
      const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      const preferredGender: 'men' | 'women' =
        req.body?.preferredGender === 'women' ? 'women' : 'men';

      if (rawName.length < 2 || rawName.length > 80) {
        res.status(400).json({ error: 'Enter a character name (2–80 characters) to research.' });
        return;
      }

      for (const rule of CORE_BLOCKED_PATTERNS) {
        if (rule.pattern.test(rawName)) {
          res.status(400).json({ error: rule.reason });
          return;
        }
      }

      // Step 1: Web-grounded historical & iconographic research using Google Search
      const researchResp = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: `Research the historical, scriptural, or traditional Hindu figure named "${rawName}".
First line MUST be strictly: GENDER: men OR GENDER: women (based on who this historical/scriptural figure actually is; if purely generic or fictional with no established gender, use "${preferredGender}").
Then provide concise, accurate scholarly notes on:
1. Who they are (era, tradition, significance in Hindu heritage).
2. Traditional Varna / social classification (Brahmin, Kshatriya, Vaishya, Shudra, or Secular).
3. Sampradaya & sectarian markings (strictly whether Shaivite Tripundra Vibhuti, Sri Vaishnavite Thiruman/Sreechurnam, Traditional Kumkum Bindi for women, or None).
4. Ashrama / marital status (for men: Brahmachari, Grihastha, Sannyasi, Acharya, king/warrior and Yajnopavita practice; for women: Sumangali, Brahmacharini, Royal Queen, Sannyasini/ascetic devotee, Senior Matriarch, or Secular).
5. Authentic traditional temple/iconographic attire (for men: lower garment drape & upper torso/shoulder garment, including stitched monastic robe/choga with waist sash for figures like Swami Vivekananda; for women: saree/Madisar/Kanjeevaram/Kashayam/Pavadai drape & blouse/pallu style).
6. Authentic hair, headwear & facial hair iconography (for men: wrapped turban/pagri, short natural hair, shikha, mundana shaven head, sage beard, jata, crown; for women: braided jada with jasmine, Andal kondai side bun, low bun, crown, ascetic bun, head covered with pallu/veil, or flowing hair).
7. Authentic ornaments/beads (Rudraksha, Tulsi, traditional temple gold, royal gold, or completely unadorned).
8. Most iconic posture/mudra and distinguishing visual features (age, expression, stance such as arms folded across chest, Samabhanga, Padmasana, and handheld items like tridanda, kamandalu, palm-leaf manuscript, garland, veena, tambura, lamp, bow, etc.).`,
        config: {
          tools: [{ googleSearch: {} }],
        },
      });

      const researchNotes = (researchResp.text ?? '').trim();
      const genderMatch = researchNotes.match(/^\s*GENDER:\s*(men|women)\b/im);
      const detectedGender: 'men' | 'women' = genderMatch
        ? (genderMatch[1].toLowerCase() as 'men' | 'women')
        : preferredGender;

      const groundingChunks =
        researchResp.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
      const sources: Array<{ title: string; uri: string }> = [];
      for (const chunk of groundingChunks) {
        const uri = chunk?.web?.uri;
        const title = chunk?.web?.title;
        if (
          typeof uri === 'string' &&
          uri.startsWith('https://') &&
          !sources.some((s) => s.uri === uri) &&
          sources.length < 3
        ) {
          sources.push({
            title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 80) : uri,
            uri,
          });
        }
      }

      const isWomen = detectedGender === 'women';
      const sampradayaEnum = isWomen ? RESEARCH_WOMEN_SAMPRADAYA_ENUM : RESEARCH_SAMPRADAYA_ENUM;
      const yajnopavitaEnum = isWomen ? RESEARCH_WOMEN_ASHRAMA_ENUM : RESEARCH_YAJNOPAVITA_ENUM;
      const adhoVastramEnum = isWomen
        ? RESEARCH_WOMEN_SAREE_DRAPE_ENUM
        : RESEARCH_ADHO_VASTRAM_ENUM;
      const uttariyaEnum = isWomen ? RESEARCH_WOMEN_BLOUSE_PALLU_ENUM : RESEARCH_UTTARIYA_ENUM;
      const hairStyleEnum = isWomen ? RESEARCH_WOMEN_HAIR_STYLE_ENUM : RESEARCH_HAIR_STYLE_ENUM;
      const abharanaEnum = isWomen ? RESEARCH_WOMEN_ABHARANA_ENUM : RESEARCH_ABHARANA_ENUM;
      const postureEnum = isWomen ? RESEARCH_WOMEN_POSTURE_ENUM : RESEARCH_POSTURE_ENUM;

      // Step 2: Map researched facts strictly onto the exact generator dropdown enums for the detected gender
      const mappingResp = await ai.models.generateContent({
        model: 'gemini-4-neon',
        contents: `Character Name: "${rawName}"
Detected Category: ${isWomen ? 'Women' : 'Men'}

Scholarly Research Notes:
${researchNotes || 'Use standard authentic Hindu historical and temple iconographic tradition.'}

Map "${rawName}" accurately to the EXACT allowed ${isWomen ? 'Women' : 'Men'} dropdown values and write a concise visual characterDescription (1–2 sentences covering age, facial features, serene expression, and iconic handheld item/scene context, without repeating raw dropdown labels).`,
        config: {
          systemInstruction: isWomen
            ? `You are a Hindu Heritage Hall curatorial iconographer for Livermore Shiva-Vishnu Temple.
Map the named female figure strictly to the exact Women enum strings provided in the JSON schema based on authentic Hindu scriptural and temple iconographic tradition:
- Be rigorously accurate on Sampradaya & Forehead Markings (e.g., Andal -> Sri Vaishnavite Sreechurnam; Karaikkal Ammaiyar, Akka Mahadevi, Mangayarkkarasiyar -> Shaivite Vibhuti + Kumkum Bindi; Gargi, Maitreyi, Sita, Draupadi, Rani Lakshmibai -> Traditional Kumkum / Tilak Bindi Only; austere ascetics without forehead marks -> None).
- Be rigorously accurate on Ashrama / Traditional Status (yajnopavita field stores Women's Traditional Status): e.g., Andal -> Brahmacharini / Unmarried Youth or Scholar; Sita, Arundhati -> Sumangali / Married Householder; Rani Lakshmibai, Rani Mangammal -> Royal Queen / Kshatriya Matriarch; Mirabai, Akka Mahadevi, Avvaiyar -> Sannyasini / Ascetic Saint or Senior Matriarch.
- Match Saree/Vastram (adhoVastram), Blouse/Pallu (uttariya), Hair Styling (e.g., Andal -> Andal Kondai; South Indian devotee -> Long Braided Plait with White Jasmine Flowers; Avvaiyar/ascetic -> Pure White Ascetic Saree + Simple Tied Low Bun), and Abharana coherently.
- Keep characterDescription focused purely on facial appearance, approximate age, demeanor/expression, saree color accent, and iconic handheld items (garland, tambura, veena, palm-leaf manuscript, parrot, etc.) under 240 chars.
- Keep researchNote to 1 concise sentence identifying who the figure is.`
            : `You are a Hindu Heritage Hall curatorial iconographer for Livermore Shiva-Vishnu Temple.
Map the named male figure strictly to the exact Men enum strings provided in the JSON schema based on authentic Hindu scriptural and temple iconographic tradition:
- Be rigorously accurate on Sampradaya exclusivity (e.g., Ramanujacharya, Vedanta Desika, Alvars -> Sri Vaishnavite; Adi Shankaracharya, Nayanmars, Chola kings, Appayya Dikshitar -> Shaivite; Swami Vivekananda, Ramakrishna, and neutral/historical figures without sectarian marks -> None).
- Be rigorously accurate on Ashrama & Yajnopavita: Sannyasis/monks in saffron Kashayam or stitched monastic robes, or Shudra/Secular figures -> "None (Sannyasi / Shudra / Secular)"; unmarried Brahmin Brahmachari -> "3-Strand Cotton (Brahmachari / Unmarried Brahmin)"; married Brahmin Grihastha -> "6-Strand Cotton (Grihastha / Married Brahmin)"; Kshatriya kings/warriors -> "Hemp / Linen Thread (Kshatriya)"; Vaishya -> "Wool Thread (Vaishya)".
- Match lower garment (adhoVastram), upper garment (uttariya), hair/headwear, and posture coherently (e.g., Swami Vivekananda -> Stitched Full-Length Monastic / Heritage Robe + Stitched Long-Sleeve Gerua / Ochre Monastic Coat + Wrapped Traditional Turban / Pagri + Arms Folded Across Chest; traditional Sannyasi -> Saffron/Ochre Kashayam Lower Wrap + Saffron/Ochre Kashayam Full Body Cloak; Ramanujacharya -> Saffron/Ochre Kashayam or Ramanuja White Ascetic Lower Wrap + Ramanuja White Yati Cloak; married orthodox Brahmin -> Panchakacham + White Angavastram).
- Keep characterDescription focused purely on facial appearance, approximate age, demeanor/expression, and iconic handheld items or historical details (under 240 chars).
- Keep researchNote to 1 concise sentence identifying who the figure is.`,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              varna: { type: Type.STRING, enum: RESEARCH_VARNA_ENUM },
              sampradaya: { type: Type.STRING, enum: sampradayaEnum },
              yajnopavita: { type: Type.STRING, enum: yajnopavitaEnum },
              adhoVastram: { type: Type.STRING, enum: adhoVastramEnum },
              uttariya: { type: Type.STRING, enum: uttariyaEnum },
              hairStyle: { type: Type.STRING, enum: hairStyleEnum },
              ornaments: { type: Type.STRING, enum: abharanaEnum },
              posture: { type: Type.STRING, enum: postureEnum },
              characterDescription: {
                type: Type.STRING,
                description:
                  'Concise 1-2 sentence description of age, facial features, expression, and iconic handheld objects for the Character Description box.',
              },
              researchNote: {
                type: Type.STRING,
                description:
                  'One concise historical summary sentence identifying who this figure is and their tradition.',
              },
            },
            required: [
              'varna',
              'sampradaya',
              'yajnopavita',
              'adhoVastram',
              'uttariya',
              'hairStyle',
              'ornaments',
              'posture',
              'characterDescription',
              'researchNote',
            ],
          },
        },
      });

      const parsed = JSON.parse((mappingResp.text ?? '{}').trim()) as Record<string, string>;

      const pickValid = (val: string | undefined, list: string[]): string =>
        val && list.includes(val) ? val : list[0];

      res.json({
        gender: detectedGender,
        varna: pickValid(parsed.varna, RESEARCH_VARNA_ENUM),
        sampradaya: pickValid(parsed.sampradaya, sampradayaEnum),
        yajnopavita: pickValid(parsed.yajnopavita, yajnopavitaEnum),
        adhoVastram: pickValid(parsed.adhoVastram, adhoVastramEnum),
        uttariya: pickValid(parsed.uttariya, uttariyaEnum),
        hairStyle: pickValid(parsed.hairStyle, hairStyleEnum),
        ornaments: pickValid(parsed.ornaments, abharanaEnum),
        posture: pickValid(parsed.posture, postureEnum),
        characterDescription: (parsed.characterDescription || '').trim().slice(0, 600),
        researchNote: (parsed.researchNote || `Researched historical profile for ${rawName}.`)
          .trim()
          .slice(0, 260),
        sources,
      });
    } catch (err: unknown) {
      const { status, message } = formatGeminiRouteError(err, 'Character research failed.');
      res.status(status).json({ error: message });
    }
  });

  // 2A. Level 1: AI Prompt Architect (transforms structured dropdowns + single description + reference photo into exact visual prompt)
  app.post('/api/characters/refine-portrait-prompt', async (req: Request, res: Response) => {
    try {
      await verifyAuthorizedStudioCaller(req);
      const textAi = getGenAIClient();
      const body = req.body as PortraitArchitectRequest;

      const combinedCheck = `${body.name || ''} ${body.varna || ''} ${body.sampradaya || ''} ${body.adhoVastram || ''} ${body.uttariya || ''} ${body.vastram || ''} ${body.hairStyle || ''} ${body.ornaments || ''} ${body.posture || ''} ${body.characterDescription || ''}`;
      for (const rule of CORE_BLOCKED_PATTERNS) {
        if (rule.pattern.test(combinedCheck)) {
          res.status(400).json({ error: rule.reason });
          return;
        }
      }

      const refImageCheck = parseInlineDataUrl(body.referenceImageDataUrl);
      if (!refImageCheck) {
        res.status(400).json({
          error:
            'A reference image is required so the generator can lock and preserve handheld objects.',
        });
        return;
      }

      const architectResult = await runPortraitPromptArchitect(textAi, body);
      res.json(architectResult);
    } catch (err: unknown) {
      const { status, message } = formatGeminiRouteError(err, 'Prompt refinement failed.');
      res.status(status).json({ error: message });
    }
  });

  // 2B. Two-Level Canonical Character Reference Portrait Generator
  // Level 1: gemini-4-neon Prompt Architect -> Level 2: gemini-nano-banana-2.1 High-Precision Image Generation/Editing
  app.post('/api/characters/generate-portrait', async (req: Request, res: Response) => {
    try {
      await verifyAuthorizedStudioCaller(req);
      const textAi = getGenAIClient();
      const imageAi = getGenAIClient('v1beta');
      const body = req.body as PortraitArchitectRequest;

      const combinedCheck = `${body.name || ''} ${body.varna || ''} ${body.sampradaya || ''} ${body.adhoVastram || ''} ${body.uttariya || ''} ${body.vastram || ''} ${body.hairStyle || ''} ${body.ornaments || ''} ${body.posture || ''} ${body.characterDescription || ''} ${body.refinedPrompt || ''}`;
      for (const rule of CORE_BLOCKED_PATTERNS) {
        if (rule.pattern.test(combinedCheck)) {
          res.status(400).json({ error: rule.reason });
          return;
        }
      }

      const refImage = parseInlineDataUrl(body.referenceImageDataUrl);
      if (!refImage) {
        res.status(400).json({
          error:
            'A reference image is required so the generator can lock and preserve handheld objects.',
        });
        return;
      }
      const hasReferenceImage = true;

      // Level 1: Always run Prompt Architect if not already compiled, or re-enforce hardcoded constraints
      let architectResult: PortraitArchitectResult;
      if (body.refinedPrompt && body.refinedPrompt.trim().length >= 30) {
        const { enforcedBlock, enforcedList } = buildHardcodedConstraintsBlock(
          body,
          hasReferenceImage
        );
        const alreadyHasBlock = body.refinedPrompt.includes('MANDATORY HARDCODED GENERATION CONSTRAINTS');
        architectResult = {
          refinedPrompt: alreadyHasBlock
            ? body.refinedPrompt.trim()
            : `${body.refinedPrompt.trim()}\n\n${enforcedBlock}`,
          enforcedConstraints: enforcedList,
          framingSummary: `${body.varna || 'Character'} · ${body.sampradaya || 'None'} · Pure #FFFFFF White Backdrop`,
        };
      } else {
        architectResult = await runPortraitPromptArchitect(textAi, body);
      }

      // Level 2: Render high-precision image via gemini-nano-banana-2.1 with mandatory reference image conditioning
      const imageParts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
      if (refImage) {
        imageParts.push({ inlineData: refImage });
      }
      const womenSreechurnamRef = isSriVaishnaviteWoman(body.gender, body.sampradaya)
        ? loadWomenSreechurnamReferenceImage()
        : null;
      if (womenSreechurnamRef) {
        imageParts.push({ inlineData: womenSreechurnamRef });
      }
      const portraitShadowMode = resolveHoloBoxShadowMode(
        body.holoboxShadowMode,
        undefined,
        'right'
      );
      const companionPoseLockPrefix =
        body.companionPoseTarget === 'seated'
          ? `[COMPANION SECOND POSE: SEATED AT EXACT SAME ANATOMICAL SCALE AS IMAGE 1]:
- IMAGE 1 is the canonical character portrait. Keep the person 100% IDENTICAL, exact same face, age, skin tone, hair/turban/beard, forehead tilak/markings, garments, borders, jewelry, visual rendering style, and exact handheld object(s).
- CHANGE ONLY THE BODY POSTURE: Render this exact same person gracefully SEATED cross-legged (Padmasana / Sukhasana) with upright serene spine, keeping the SAME natural head-to-shoulder proportions and visual fidelity as Image 1 so the standing and seated poses match seamlessly at the exact same life-size scale in films and HoloBox displays.
- ${buildPortraitBackgroundLock(portraitShadowMode)}

`
          : body.companionPoseTarget === 'standing'
            ? `[COMPANION SECOND POSE: STANDING AT EXACT SAME ANATOMICAL SCALE AS IMAGE 1]:
- IMAGE 1 is the canonical character portrait. Keep the person 100% IDENTICAL, exact same face, age, skin tone, hair/turban/beard, forehead tilak/markings, garments, borders, jewelry, visual rendering style, and exact handheld object(s).
- CHANGE ONLY THE BODY POSTURE: Render this exact same person calmly STANDING upright (Samabhanga, symmetrical balanced stance) with BOTH COMPLETE FEET fully visible, keeping the SAME natural head-to-shoulder proportions and visual fidelity as Image 1 so the standing and seated poses match seamlessly at the exact same life-size scale in films and HoloBox displays.
- ${buildPortraitBackgroundLock(portraitShadowMode)}

`
            : '';

      const level2PromptText = womenSreechurnamRef
        ? `${companionPoseLockPrefix}[ATTACHED VISUAL REFERENCES: STRICT COMPLIANCE REQUIRED]\n- IMAGE 1 (Character Reference): Preserve the character's identity and exact handheld object(s).\n- IMAGE 2 (EXACT Sri Vaishnavite Women's Sreechurnam Forehead Reference): Replicate Image 2's EXACT Sreechurnam forehead marking, a small crisp white clay shallow V-shaped chevron base centered directly between the eyebrows with a single slender deep crimson-red vertical tapered line (rounded teardrop base resting just above the white V-chevron, tapering smoothly upward to a fine point), strictly on the FOREHEAD ONLY. Strictly NO tall white vertical U-arms on the forehead and strictly ZERO markings anywhere else on the neck, chest, shoulders, arms, hands, or body.\n\n${architectResult.refinedPrompt}`
        : `${companionPoseLockPrefix}${architectResult.refinedPrompt}`;
      imageParts.push({ text: level2PromptText });

      const response = await imageAi.models.generateContent({
        model: 'gemini-nano-banana-2.1',
        contents: { parts: imageParts },
        config: {
          imageConfig: {
            aspectRatio: '1:1',
            imageSize: '1K',
          },
        },
      });

      let rawPortrait: ResolvedRefImage | null = null;
      for (const part of response.candidates?.[0]?.content?.parts ?? []) {
        if (part.inlineData?.data) {
          rawPortrait = {
            mimeType: part.inlineData.mimeType ?? 'image/png',
            data: part.inlineData.data,
          };
          break;
        }
      }

      if (!rawPortrait) {
        res.status(502).json({ error: 'Portrait model did not return an image. Please try again.' });
        return;
      }

      // Deterministically clean any grey studio floor to pure #FFFFFF, pin full head-to-feet
      // figure inside HoloBox-safe margins (91% floor line, >=10% side margins), and composite
      // the matching grounded 3D contact + horizontal-to-vertical L-shadow behind the figure.
      const normalized = await buildHoloBoxCanonicalFrame(rawPortrait, {
        targetWidth: 1024,
        targetHeight: 1024,
        isPortraitSquare: true,
        shadowMode: portraitShadowMode,
      });
      const finalImg = normalized?.frame ?? rawPortrait;
      const imageDataUrl = `data:${finalImg.mimeType};base64,${finalImg.data}`;

      res.json({
        imageDataUrl,
        refinedPrompt: architectResult.refinedPrompt,
        enforcedConstraints: architectResult.enforcedConstraints,
        framingSummary: architectResult.framingSummary,
      });
    } catch (err: unknown) {
      const { status, message } = formatGeminiRouteError(
        err,
        'Character portrait generation failed.'
      );
      res.status(status).json({ error: message });
    }
  });

  // 3. Generate Strict Multi-Character Video via Google Veo / Omni Flash (gemini-omni-1.2-flash Interactions API)
  app.post('/api/videos/generate', async (req: Request, res: Response) => {
    try {
      await verifyAuthorizedStudioCaller(req);
      const ai = getGenAIClient();

      const {
        videoId,
        title,
        category,
        visualPreset,
        scenePrompt,
        characters,
        aspectRatio = '16:9',
        duration = '8s',
        resolution = '1080p',
        plainWhiteBg = false,
        holoboxShadowMode,
        mandatoryStyleDirective,
        restrictedTerms,
      } = req.body as AuditRequestBody & {
        videoId: string;
        aspectRatio?: '16:9' | '9:16';
        duration?: '5s' | '8s' | '10s' | '15s';
        resolution?: SupportedVideoResolution;
        plainWhiteBg?: boolean;
        holoboxShadowMode?: HoloBoxShadowMode;
      };

      if (!videoId || !/^vid_[0-9]+$/.test(videoId)) {
        res.status(400).json({ error: 'Invalid deterministic videoId.' });
        return;
      }

      const resolvedResolution = resolveVideoResolution(resolution, '1080p');
      const resolvedAspectRatio: '16:9' | '9:16' = aspectRatio === '9:16' ? '9:16' : '16:9';
      const isPlainWhiteHoloBox = isPlainWhiteHoloBoxRequest({
        visualPreset,
        scenePrompt,
        plainWhiteBg,
      });
      const resolvedShadowMode = resolveHoloBoxShadowMode(holoboxShadowMode, undefined, 'right');

      // Step A: Re-verify strict curatorial guardrails server-side (cannot be bypassed by client)
      const audit = await runCuratorialGuardrailAudit(ai, {
        title,
        category,
        visualPreset,
        scenePrompt,
        characters,
        mandatoryStyleDirective,
        restrictedTerms,
      });

      if (!audit.approved) {
        res.status(422).json({
          error: `Curatorial Guardrail Rejected: ${audit.violatedRule}. ${audit.summary}`,
          audit,
        });
        return;
      }

      // Step B: Gather up to 6 canonical character reference images & strict pixel-verified identity locks
      const selectedChars = characters.slice(0, 6);
      const inputParts: Array<
        | { type: 'image'; mime_type: string; data: string }
        | { type: 'text'; text: string }
      > = [];

      const charBindingsText: string[] = [];
      const MAX_TOTAL_SCENE_REF_IMAGES = 6;
      const canonicalDims = getTargetVideoDimensions(
        resolvedAspectRatio,
        resolvedResolution === '4k' ? '1080p' : resolvedResolution
      );

      for (let charIdx = 0; charIdx < selectedChars.length; charIdx += 1) {
        const char = selectedChars[charIdx];
        const allCharUrls: string[] = [];
        if (char.imageUrl) allCharUrls.push(char.imageUrl);
        if (Array.isArray(char.additionalImageUrls)) {
          for (const extra of char.additionalImageUrls) {
            if (typeof extra === 'string' && extra.length >= 5 && allCharUrls.length < 2) {
              allCharUrls.push(extra);
            }
          }
        }

        const attachedIndices: string[] = [];
        let primaryVisionLock: ReferenceImageFidelityLock | null = null;
        for (let poseIdx = 0; poseIdx < allCharUrls.length; poseIdx += 1) {
          if (inputParts.length >= MAX_TOTAL_SCENE_REF_IMAGES) break;
          const imgUrl = allCharUrls[poseIdx];
          let resolvedImg = await resolveCharacterImageBytesAsync(imgUrl);
          if (resolvedImg) {
            if (poseIdx === 0) {
              primaryVisionLock = await inspectReferenceImageLock(ai, resolvedImg);
            }
            // For single-character plain-white HoloBox videos, pin Image #1 onto the exact canonical
            // 93% floor-line + life-size height + grounded 3D shadow frame so intro videos match loops to the millimeter.
            if (isPlainWhiteHoloBox && selectedChars.length === 1 && charIdx === 0 && poseIdx === 0) {
              const targetCm = inferDefaultHoloBoxHeightCm(
                `${char.imageLabels?.[0] || ''} ${char.demeanorRules || ''} ${scenePrompt || ''}`
              );
              const canonical = await buildHoloBoxCanonicalFrame(resolvedImg, {
                targetWidth: canonicalDims.width,
                targetHeight: canonicalDims.height,
                targetHeightCm: targetCm,
                isPortraitSquare: false,
                shadowMode: resolvedShadowMode,
              });
              if (canonical) {
                resolvedImg = canonical.frame;
              }
            }
            inputParts.push({
              type: 'image',
              mime_type: resolvedImg.mimeType,
              data: resolvedImg.data,
            });
            const poseLabel = char.imageLabels?.[poseIdx]?.trim() || `Pose ${poseIdx + 1}`;
            attachedIndices.push(`Reference Image #${inputParts.length} (${poseLabel})`);
          }
        }

        const visionLockBlock = primaryVisionLock
          ? `\n- PIXEL-VERIFIED VISUAL STYLE (LOCKED): ${primaryVisionLock.visualStyle}
- PIXEL-VERIFIED FACE & MARKINGS (LOCKED): ${primaryVisionLock.faceAndHead}
- PIXEL-VERIFIED ATTIRE & JEWELRY (LOCKED): ${primaryVisionLock.attireAndJewelry}
- PIXEL-VERIFIED HANDHELD OBJECT(S) (100% IMMUTABLE): ${primaryVisionLock.handheldObjects}`
          : '';

        if (attachedIndices.length > 0) {
          charBindingsText.push(
            `[${attachedIndices.join(', ')}: ZERO-DEVIATION IDENTITY & HANDHELD OBJECT LOCK for "${char.name}" (${char.honorificRole})]:${visionLockBlock}
- STRICT RULE: The character "${char.name}" in every frame MUST look 100% IDENTICAL to ${attachedIndices.join(' and ')}, exact same face, age, skin tone, hair, markings, clothes, and EXACT SAME handheld object(s) in the exact same hand(s). NEVER change, drop, morph, or swap what they are holding.`
          );
        } else {
          charBindingsText.push(
            `[MANDATORY CHARACTER LOCK for "${char.name}" (${char.honorificRole})]:
- Exact Appearance: ${char.visualDescription}
- Mandatory Attire: ${char.attireRules}
- Mandatory Posture & Demeanor: ${char.demeanorRules}`
          );
        }
      }

      const presetGuide = isPlainWhiteHoloBox
        ? VISUAL_PRESET_DESCRIPTIONS.holobox_pure_white
        : VISUAL_PRESET_DESCRIPTIONS[visualPreset] ||
          VISUAL_PRESET_DESCRIPTIONS.sandstone_deepam_cinema;

      const holoboxWhiteRules = isPlainWhiteHoloBox
        ? `\nMANDATORY HOLOBOX 3D TRANSPARENT-LCD LOCK (NON-NEGOTIABLE):
${buildHoloBoxLightingAndShadowPrompt(resolvedShadowMode)}
- FULL FIGURE INSIDE SAFE MARGINS: Keep 100% of the character from top of head/turban to BOTH COMPLETE FEET cleanly inside the frame with >=10% empty white on left & right, >=7% empty white below the feet, and >=6% above the head. Lock the camera completely stationary (zero zoom, zero pan, zero drift).`
        : '';

      const compiledPrompt =
        charBindingsText.length > 0
          ? `ABSOLUTE #1 PRIORITY: PIXEL-FAITHFUL CHARACTER & HANDHELD OBJECT LOCK:
The attached reference image(s) are the ABSOLUTE VISUAL GROUND TRUTH. Every person in this video MUST look 100% IDENTICAL to their attached reference image, exact same face, exact same skin tone and age, exact same hair/beard/headwear, exact same forehead markings/tilak, exact same clothes/colors/draping/jewelry, exact same visual rendering style, AND exact same handheld object(s) held in the exact same hand(s). NEVER redesign, restyle, swap, remove, or morph the person or anything they are holding.

${charBindingsText.join('\n\n')}

APPROVED SCENE ACTION ("${title}": ${duration} clip):
${scenePrompt}${holoboxWhiteRules}

ENVIRONMENT & CULTURAL SETTING (BACKGROUND ONLY: DO NOT ALTER CHARACTERS OR HANDHELD ITEMS):
${presetGuide}
${mandatoryStyleDirective || 'Maintain authentic Sattvic Hindu temple aesthetics and respectful framing.'}`
          : `SCENE FOCUS (NO CATALOG CHARACTERS SELECTED):
Depict ONLY the exact setting, atmosphere, and people described in the scene prompt below. Do NOT insert any unmentioned featured saint, acharya, or catalog character.

APPROVED SCENE ACTION ("${title}": ${duration} clip):
${scenePrompt}${holoboxWhiteRules}

ENVIRONMENT & CULTURAL SETTING:
${presetGuide}
${mandatoryStyleDirective || 'Maintain authentic Sattvic Hindu temple aesthetics and respectful framing.'}`;

      inputParts.push({
        type: 'text',
        text: compiledPrompt,
      });

      // Step C: Invoke gemini-omni-1.2-flash via Gemini Interactions API (v1beta)
      const aiBeta = getGenAIClient('v1beta');
      const interaction = await aiBeta.interactions.create(
        {
          model: 'gemini-omni-1.2-flash',
          input: inputParts,
          background: false,
          store: true,
          stream: false,
          response_format: {
            type: 'video',
            aspect_ratio: resolvedAspectRatio,
            duration: duration,
            resolution: resolvedResolution,
          },
        },
        { timeout: 300000 }
      );

      let videoDataBase64: string | undefined = interaction.output_video?.data;
      let videoUri: string | undefined = interaction.output_video?.uri;

      if (!videoDataBase64 && !videoUri && Array.isArray(interaction.steps)) {
        for (const step of interaction.steps) {
          if (step.type === 'model_output' && Array.isArray(step.content)) {
            for (const item of step.content) {
              if (item.type === 'video') {
                const vItem = item as { data?: string; uri?: string };
                if (vItem.data) videoDataBase64 = vItem.data;
                if (vItem.uri) videoUri = vItem.uri;
              }
            }
          }
        }
      }

      const outputFilePath = path.join(GENERATED_VIDEOS_DIR, `${videoId}.mp4`);

      if (videoDataBase64) {
        const buffer = Buffer.from(videoDataBase64, 'base64');
        fs.writeFileSync(outputFilePath, buffer);
      } else if (videoUri) {
        const apiKey = getSanitizedGeminiApiKey();
        const separator = videoUri.includes('?') ? '&' : '?';
        const downloadRes = await fetch(
          videoUri.startsWith('http') ? `${videoUri}${separator}key=${encodeURIComponent(apiKey)}` : videoUri
        );
        if (!downloadRes.ok) {
          throw new Error(`Failed to retrieve generated video stream (${downloadRes.status}).`);
        }
        const arrBuf = await downloadRes.arrayBuffer();
        fs.writeFileSync(outputFilePath, Buffer.from(arrBuf));
      } else {
        throw new Error('Video generation completed without a playable video payload.');
      }

      if (isPlainWhiteHoloBox) {
        await postProcessHoloBoxWhiteVideo(outputFilePath);
      }

      res.json({
        videoUrl: `/api/videos/stream/${videoId}`,
        complianceNote: audit.summary,
        interactionId: interaction.id || '',
      });
    } catch (err: unknown) {
      console.error('Video generation error:', err);
      const { status, message } = formatGeminiRouteError(err, 'Video generation failed.');
      res.status(status).json({ error: message });
    }
  });

  // Helper: resolve a video file strictly within GENERATED_VIDEOS_DIR
  function resolveExistingVideoFile(rawId: string): { filePath: string; contentType: string } | null {
    if (!SAFE_VIDEO_FILE_KEY_REGEX.test(rawId)) return null;
    const candidates: Array<{ ext: string; contentType: string }> = [
      { ext: '.mp4', contentType: 'video/mp4' },
      { ext: '.webm', contentType: 'video/webm' },
    ];
    for (const c of candidates) {
      const candidatePath = path.resolve(GENERATED_VIDEOS_DIR, `${rawId}${c.ext}`);
      if (
        candidatePath.startsWith(GENERATED_VIDEOS_DIR + path.sep) &&
        fs.existsSync(candidatePath)
      ) {
        return { filePath: candidatePath, contentType: c.contentType };
      }
    }
    return null;
  }

  interface VideoFileInspection {
    valid: boolean;
    sizeBytes: number;
    durationSec: number;
    width: number;
    height: number;
    hasAudio: boolean;
    frameCount: number;
    reason?: string;
  }

  async function inspectPlayableVideoFile(filePath: string): Promise<VideoFileInspection> {
    if (!fs.existsSync(filePath)) {
      return {
        valid: false,
        sizeBytes: 0,
        durationSec: 0,
        width: 0,
        height: 0,
        hasAudio: false,
        frameCount: 0,
        reason: 'Video file does not exist on disk.',
      };
    }

    const stat = fs.statSync(filePath);
    const sizeBytes = stat.size;
    if (sizeBytes < 8192) {
      return {
        valid: false,
        sizeBytes,
        durationSec: 0,
        width: 0,
        height: 0,
        hasAudio: false,
        frameCount: 0,
        reason: `Video file is too small (${sizeBytes} bytes).`,
      };
    }

    // Reject accidental HTML / JSON error responses saved as .mp4
    try {
      const headBuf = Buffer.alloc(Math.min(64, sizeBytes));
      const fd = fs.openSync(filePath, 'r');
      try {
        fs.readSync(fd, headBuf, 0, headBuf.length, 0);
      } finally {
        fs.closeSync(fd);
      }
      const headAscii = headBuf.toString('utf8').trimStart().toLowerCase();
      if (
        headAscii.startsWith('<!doctype') ||
        headAscii.startsWith('<html') ||
        headAscii.startsWith('{"error') ||
        headAscii.startsWith('error:')
      ) {
        return {
          valid: false,
          sizeBytes,
          durationSec: 0,
          width: 0,
          height: 0,
          hasAudio: false,
          frameCount: 0,
          reason: 'Downloaded video payload was an error page instead of an MP4.',
        };
      }
    } catch {
      // Proceed to ffprobe/ffmpeg inspection
    }

    let durationSec = 0;
    let width = 0;
    let height = 0;
    let hasAudio = false;
    let hasVideo = false;
    let frameCount = 0;

    if (FFPROBE_BIN) {
      try {
        const { stdout } = await execFileAsync(
          FFPROBE_BIN,
          [
            '-v',
            'error',
            '-show_entries',
            'format=duration:stream=codec_type,width,height,nb_frames,duration',
            '-of',
            'json',
            filePath,
          ],
          { timeout: 15000 }
        );
        const parsed = JSON.parse(stdout || '{}') as {
          format?: { duration?: string };
          streams?: Array<{
            codec_type?: string;
            width?: number;
            height?: number;
            nb_frames?: string;
            duration?: string;
          }>;
        };
        const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
        const videoStream = streams.find((s) => s.codec_type === 'video');
        hasVideo = Boolean(videoStream);
        hasAudio = streams.some((s) => s.codec_type === 'audio');
        if (videoStream) {
          width = Number(videoStream.width) || 0;
          height = Number(videoStream.height) || 0;
          const nb = Number.parseInt(String(videoStream.nb_frames || '0'), 10);
          if (Number.isFinite(nb) && nb > 0) {
            frameCount = nb;
          }
          const streamDur = Number.parseFloat(String(videoStream.duration || '0'));
          if (Number.isFinite(streamDur) && streamDur > 0) {
            durationSec = Number(streamDur.toFixed(2));
          }
        }
        const fmtDur = Number.parseFloat(String(parsed.format?.duration || '0'));
        if (Number.isFinite(fmtDur) && fmtDur > 0 && durationSec <= 0) {
          durationSec = Number(fmtDur.toFixed(2));
        }
      } catch {
        // Fall through to ffmpeg inspection
      }
    }

    if (!hasVideo || durationSec <= 0 || width < 64 || height < 64) {
      try {
        const probed = await probeMediaViaFfmpeg(filePath);
        if (probed.width >= 64 && probed.height >= 64) {
          hasVideo = true;
          width = width || probed.width;
          height = height || probed.height;
        }
        if (probed.durationSec > 0 && durationSec <= 0) {
          durationSec = probed.durationSec;
        }
        hasAudio = hasAudio || probed.hasAudio;
      } catch {
        // Keep current values
      }
    }

    // If container metadata omitted nb_frames or looks suspiciously short, count real video packets
    if (hasVideo && frameCount < 12) {
      try {
        if (FFPROBE_BIN) {
          const { stdout } = await execFileAsync(
            FFPROBE_BIN,
            [
              '-v',
              'error',
              '-select_streams',
              'v:0',
              '-count_packets',
              '-show_entries',
              'stream=nb_read_packets',
              '-of',
              'default=noprint_wrappers=1:nokey=1',
              filePath,
            ],
            { timeout: 20000 }
          );
          const pktCount = Number.parseInt((stdout || '').trim(), 10);
          if (Number.isFinite(pktCount) && pktCount > frameCount) {
            frameCount = pktCount;
          }
        }
      } catch {
        // Non-fatal
      }
    }

    if (!hasVideo || width < 64 || height < 64) {
      return {
        valid: false,
        sizeBytes,
        durationSec,
        width,
        height,
        hasAudio,
        frameCount,
        reason: 'Generated MP4 contains no valid video stream.',
      };
    }

    if (!Number.isFinite(durationSec) || durationSec < 1.0) {
      return {
        valid: false,
        sizeBytes,
        durationSec: Number.isFinite(durationSec) ? durationSec : 0,
        width,
        height,
        hasAudio,
        frameCount,
        reason: `Generated video duration is empty or too short (${durationSec.toFixed(2)}s).`,
      };
    }

    if (frameCount > 0 && frameCount < 12) {
      return {
        valid: false,
        sizeBytes,
        durationSec,
        width,
        height,
        hasAudio,
        frameCount,
        reason: `Generated video has too few decodable frames (${frameCount}).`,
      };
    }

    return {
      valid: true,
      sizeBytes,
      durationSec,
      width,
      height,
      hasAudio,
      frameCount,
    };
  }

  async function probeVideoMetadata(
    filePath: string
  ): Promise<{ durationSec: number; hasAudio: boolean }> {
    const inspected = await inspectPlayableVideoFile(filePath);
    if (inspected.durationSec > 0) {
      return { durationSec: inspected.durationSec, hasAudio: inspected.hasAudio };
    }
    return { durationSec: 0, hasAudio: inspected.hasAudio };
  }

  type HoloBoxClipMode =
    | 'idle'
    | 'speaking'
    | 'listening'
    | 'transition_idle_to_listening'
    | 'transition_listening_to_speaking'
    | 'transition_speaking_to_listening'
    | 'greeting_namaste'
    | 'blessing_farewell';

  function isValidHoloBoxClipMode(value: unknown): value is HoloBoxClipMode {
    return (
      value === 'idle' ||
      value === 'speaking' ||
      value === 'listening' ||
      value === 'transition_idle_to_listening' ||
      value === 'transition_listening_to_speaking' ||
      value === 'transition_speaking_to_listening' ||
      value === 'greeting_namaste' ||
      value === 'blessing_farewell'
    );
  }

  function isRepeatingHoloBoxLoopMode(mode: HoloBoxClipMode): boolean {
    return mode === 'idle' || mode === 'speaking' || mode === 'listening';
  }

  function isTransitionHoloBoxMode(mode: HoloBoxClipMode): boolean {
    return (
      mode === 'transition_idle_to_listening' ||
      mode === 'transition_listening_to_speaking' ||
      mode === 'transition_speaking_to_listening'
    );
  }

  interface LoopInteractionMeta {
    mode: HoloBoxClipMode;
    isRepeatingLoop: boolean;
    anchorPath?: string;
    targetDurationSec: number;
    targetWidth?: number;
    targetHeight?: number;
    aspectRatio: '16:9' | '9:16';
    resolution: SupportedVideoResolution;
    generationResolution?: SupportedVideoResolution;
    singleAnchorImage?: { type: 'image'; mime_type: string; data: string };
    retryPrompt?: string;
    characterName?: string;
    startedAt: number;
  }

  // Track background interaction IDs for HoloBox loops, one-shot transitions/gestures, and
  // plain-white clips so polling always applies exact anchor-pinned zero-jump post-processing
  // and automatically retries if the video model emits an empty/0-second/corrupt render.
  const loopInteractionRegistry = new Map<string, LoopInteractionMeta>();
  const plainWhiteInteractionRegistry = new Set<string>();

  /**
   * Re-encodes any uploaded video (MOV/HEVC/WebM/MP4) into a universally supported
   * browser-safe H.264 (yuv420p) + AAC MP4 with +faststart moov atom.
   */
  async function normalizeVideoToWebMp4(
    inputFilePath: string,
    outputMp4Path: string
  ): Promise<void> {
    const meta = await probeVideoMetadata(inputFilePath);
    const args: string[] = [
      '-y',
      '-i',
      inputFilePath,
      '-vf',
      'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '22',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
    ];
    if (meta.hasAudio) {
      args.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2');
    } else {
      args.push('-an');
    }
    args.push(outputMp4Path);

    await execFileAsync(FFMPEG_BIN, args, { timeout: 90000 });
  }

  /**
   * Calibrates plain-white / HoloBox non-loop videos (e.g., Introduction Videos) so off-white
   * compression haze snaps cleanly to pure #FFFFFF clear glass on the transparent LCD while
   * keeping skin tones, shaded white garments, and audio 100% intact.
   */
  async function postProcessHoloBoxWhiteVideo(filePath: string): Promise<{ durationSec: number }> {
    const inspected = await inspectPlayableVideoFile(filePath);
    if (!inspected.valid) {
      throw new Error(inspected.reason || 'Generated video file is empty or unreadable.');
    }
    const tmpCleanPath = path.resolve(
      GENERATED_VIDEOS_DIR,
      `hb_white_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp4`
    );
    if (!tmpCleanPath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
      return { durationSec: inspected.durationSec };
    }

    try {
      const ffArgs: string[] = [
        '-y',
        '-i',
        filePath,
        '-vf',
        `scale=trunc(iw/2)*2:trunc(ih/2)*2,${HOLOBOX_WHITE_CURVE_FILTER},format=yuv420p`,
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '18',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
      ];
      if (inspected.hasAudio) {
        ffArgs.push('-c:a', 'copy');
      } else {
        ffArgs.push('-an');
      }
      ffArgs.push(tmpCleanPath);

      await execFileAsync(FFMPEG_BIN, ffArgs, { timeout: 90000 });
      const cleanedCheck = await inspectPlayableVideoFile(tmpCleanPath);
      if (cleanedCheck.valid) {
        fs.renameSync(tmpCleanPath, filePath);
        return { durationSec: cleanedCheck.durationSec };
      }
      return { durationSec: inspected.durationSec };
    } catch (err) {
      console.warn(
        'HoloBox pure-white video calibration skipped (keeping original valid video):',
        err instanceof Error ? err.message : err
      );
      return { durationSec: inspected.durationSec };
    } finally {
      if (fs.existsSync(tmpCleanPath)) {
        try {
          fs.unlinkSync(tmpCleanPath);
        } catch {
          // Ignore temp cleanup errors
        }
      }
    }
  }

  /**
   * Anchor-pinned zero-jump post-processor for HoloBox transparent-LCD loops & state transitions.
   *
   * - Strictly validates input & output playability (never silently passes a 00:00 or corrupt MP4).
   * - Enforces exact target duration (5.00s / 120 frames for repeating loops & 5s mudra clips,
   *   3.00s / 72 frames for transitions) using natural gentle speed matching or smooth edge padding.
   * - Pins Frame 0 to the exact canonical 9:16 anchor and smoothly blends the closing frames back
   *   into the anchor so switching/looping has ZERO jump and ZERO stutter.
   * - Caps `-loop 1` anchor input with `-t` so FFmpeg can never hang on an infinite image stream.
   */
  async function makeSeamlessLoopVideo(
    filePath: string,
    options?: {
      anchorImagePath?: string;
      isOneShotBridge?: boolean;
      targetDurationSec?: number;
      targetWidth?: number;
      targetHeight?: number;
      keepAnchorFile?: boolean;
    }
  ): Promise<{ durationSec: number }> {
    const rawCheck = await inspectPlayableVideoFile(filePath);
    if (!rawCheck.valid || rawCheck.durationSec < 1.5) {
      throw new Error(
        rawCheck.reason ||
          `Generated loop video was empty or too short (${rawCheck.durationSec.toFixed(2)}s).`
      );
    }

    const isOneShot = Boolean(options?.isOneShotBridge);
    const targetSec =
      typeof options?.targetDurationSec === 'number' && options.targetDurationSec >= 2
        ? options.targetDurationSec
        : isOneShot
          ? 3
          : 5;
    const fps = 24;
    const targetFrames = Math.max(48, Math.round(targetSec * fps));
    const exactDurationSec = Number((targetFrames / fps).toFixed(4));
    const requestedW =
      typeof options?.targetWidth === 'number' && options.targetWidth >= 64
        ? options.targetWidth
        : rawCheck.width || 1080;
    const requestedH =
      typeof options?.targetHeight === 'number' && options.targetHeight >= 64
        ? options.targetHeight
        : rawCheck.height || 1920;
    const outW = Math.max(64, Math.floor(requestedW / 2) * 2);
    const outH = Math.max(64, Math.floor(requestedH / 2) * 2);

    // Gentle natural speed normalization when the raw render is close to targetSec (e.g. 4.0s-6.4s -> 5.00s),
    // plus tpad clone safety net so `[main]` is guaranteed to supply all `targetFrames` frames without cutting short.
    const rawRatio = targetSec / rawCheck.durationSec;
    const clampedPtsScale = Math.max(0.78, Math.min(1.28, rawRatio));
    const scaledEstSec = rawCheck.durationSec * clampedPtsScale;
    const extraPadSec =
      scaledEstSec < targetSec + 0.25 ? Number((targetSec - scaledEstSec + 0.5).toFixed(2)) : 0;

    const fadeInFrames = isOneShot
      ? Math.min(4, Math.max(2, Math.floor(targetFrames / 16)))
      : Math.min(6, Math.max(4, Math.floor(targetFrames / 18)));
    const fadeOutFrames = isOneShot
      ? Math.min(6, Math.max(3, Math.floor(targetFrames / 12)))
      : Math.min(14, Math.max(8, Math.floor(targetFrames / 8)));

    const fadeInDurSec = Number((fadeInFrames / fps).toFixed(4));
    const fadeOutStartSec = Number(((targetFrames - fadeOutFrames) / fps).toFixed(4));
    const fadeOutDurSec = Number(
      (((isOneShot ? fadeOutFrames : fadeOutFrames + 1)) / fps).toFixed(4)
    );

    const hasExternalAnchor = Boolean(
      options?.anchorImagePath &&
        fs.existsSync(options.anchorImagePath) &&
        fs.statSync(options.anchorImagePath).size > 512
    );

    const tmpLoopPath = path.resolve(
      GENERATED_VIDEOS_DIR,
      `loop_tmp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp4`
    );
    if (!tmpLoopPath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
      throw new Error('Invalid temporary path for loop post-processing.');
    }

    const mainTimingChain = [
      `setpts=(PTS-STARTPTS)*${clampedPtsScale.toFixed(4)}`,
      `fps=${fps}`,
      `scale=${outW}:${outH}:flags=lanczos`,
      HOLOBOX_WHITE_CURVE_FILTER,
      ...(extraPadSec > 0 ? [`tpad=stop_mode=clone:stop_duration=${extraPadSec}`] : []),
      `trim=start_frame=0:end_frame=${targetFrames}`,
      `setpts=PTS-STARTPTS`,
    ].join(',');

    try {
      const ffArgs: string[] = ['-y', '-i', filePath];
      let filterComplex = '';

      if (hasExternalAnchor && options?.anchorImagePath) {
        // Scale & white-calibrate the single PNG frame ONCE before looping it to targetFrames (~2x faster FFmpeg pass)
        ffArgs.push('-i', options.anchorImagePath);
        filterComplex = [
          `[1:v]scale=${outW}:${outH}:flags=lanczos,${HOLOBOX_WHITE_CURVE_FILTER},format=yuv420p,loop=loop=${Math.max(1, targetFrames - 1)}:size=1:start=0,setpts=N/(${fps}*TB)[anchor]`,
          `[0:v]${mainTimingChain},format=yuva420p,fade=t=in:st=0:d=${fadeInDurSec}:alpha=1,fade=t=out:st=${fadeOutStartSec}:d=${fadeOutDurSec}:alpha=1[main]`,
          `[anchor][main]overlay=shortest=1:format=auto,format=yuv420p[vout]`,
        ].join(';');
      } else {
        filterComplex = [
          `[0:v]${mainTimingChain},split=2[v_base][v_main]`,
          `[v_base]trim=start_frame=0:end_frame=1,loop=-1:1:0,trim=start_frame=0:end_frame=${targetFrames},setpts=PTS-STARTPTS,format=yuv420p[anchor]`,
          `[v_main]format=yuva420p,fade=t=in:st=0:d=${fadeInDurSec}:alpha=1,fade=t=out:st=${fadeOutStartSec}:d=${fadeOutDurSec}:alpha=1[main]`,
          `[anchor][main]overlay=shortest=1:format=auto,format=yuv420p[vout]`,
        ].join(';');
      }

      ffArgs.push(
        '-filter_complex',
        filterComplex,
        '-map',
        '[vout]',
        '-an',
        '-r',
        String(fps),
        '-t',
        String(exactDurationSec),
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '18',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        tmpLoopPath
      );

      await execFileAsync(FFMPEG_BIN, ffArgs, { timeout: 90000 });
      const loopOutCheck = await inspectPlayableVideoFile(tmpLoopPath);
      if (loopOutCheck.valid && loopOutCheck.durationSec >= targetSec - 0.35) {
        fs.renameSync(tmpLoopPath, filePath);
        return { durationSec: loopOutCheck.durationSec };
      }
      throw new Error(
        loopOutCheck.reason ||
          `Anchor-pinned loop render produced invalid duration (${loopOutCheck.durationSec}s).`
      );
    } catch (loopErr) {
      console.warn(
        'Anchor-pinned seamless loop FFmpeg pass failed; retrying clean exact-duration pure-white encode:',
        loopErr instanceof Error ? loopErr.message : loopErr
      );
      if (fs.existsSync(tmpLoopPath)) {
        try {
          fs.unlinkSync(tmpLoopPath);
        } catch {
          // ignore
        }
      }
      // Clean deterministic fallback: normalize exact duration + pure-white curve + browser-safe H.264
      const fallbackArgs = [
        '-y',
        '-i',
        filePath,
        '-vf',
        `${mainTimingChain},format=yuv420p`,
        '-an',
        '-r',
        String(fps),
        '-t',
        String(exactDurationSec),
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '18',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        tmpLoopPath,
      ];
      await execFileAsync(FFMPEG_BIN, fallbackArgs, { timeout: 90000 });
      const fallbackCheck = await inspectPlayableVideoFile(tmpLoopPath);
      if (!fallbackCheck.valid || fallbackCheck.durationSec < targetSec - 0.35) {
        throw new Error(
          fallbackCheck.reason ||
            `Loop post-processing produced an unplayable video (${fallbackCheck.durationSec}s).`
        );
      }
      fs.renameSync(tmpLoopPath, filePath);
      return { durationSec: fallbackCheck.durationSec };
    } finally {
      if (fs.existsSync(tmpLoopPath)) {
        try {
          fs.unlinkSync(tmpLoopPath);
        } catch {
          // Ignore temp cleanup errors
        }
      }
      if (!options?.keepAnchorFile && options?.anchorImagePath && fs.existsSync(options.anchorImagePath)) {
        try {
          fs.unlinkSync(options.anchorImagePath);
        } catch {
          // Ignore anchor cleanup errors
        }
      }
    }
  }

  interface InteractionVideoPayload {
    id?: string;
    status?: string;
    error?: { message?: string; code?: string | number } | string;
    errors?: Array<{ message?: string; code?: string | number } | string>;
    output_video?: { data?: string; uri?: string };
    output_text?: string;
    outputs?: Array<{ type?: string; data?: string; uri?: string; text?: string }>;
    steps?: Array<{
      type?: string;
      content?: Array<{ type?: string; data?: string; uri?: string; text?: string }>;
    }>;
  }

  function extractInteractionError(interaction: InteractionVideoPayload, fallback: string): string {
    // Interactions API v1beta returns failures in `interaction.errors` (array of { message, code })
    if (Array.isArray(interaction.errors) && interaction.errors.length > 0) {
      const messages = interaction.errors
        .map((entry) => {
          if (typeof entry === 'string') return entry.trim();
          if (entry && typeof entry === 'object' && entry.message) {
            return String(entry.message).trim();
          }
          if (entry && typeof entry === 'object' && entry.code) {
            return String(entry.code).trim();
          }
          return '';
        })
        .filter(Boolean);
      if (messages.length > 0) {
        return messages.join(' ');
      }
    }
    if (typeof interaction.error === 'string' && interaction.error.trim()) {
      return interaction.error.trim();
    }
    if (interaction.error && typeof interaction.error === 'object' && interaction.error.message) {
      return String(interaction.error.message).trim();
    }
    if (interaction.output_text && interaction.output_text.trim()) {
      return interaction.output_text.trim().slice(0, 320);
    }
    if (Array.isArray(interaction.steps)) {
      for (let i = interaction.steps.length - 1; i >= 0; i -= 1) {
        const step = interaction.steps[i];
        // Never treat echoed `user_input` prompt text as an error message
        if (String(step?.type || '').toLowerCase() === 'user_input') {
          continue;
        }
        if (Array.isArray(step?.content)) {
          const textItem = step.content.find((c) => c.type === 'text' && c.text?.trim());
          if (textItem?.text) return textItem.text.trim().slice(0, 320);
        }
      }
    }
    return fallback;
  }

  function isNonRetryableInteractionError(
    interaction?: InteractionVideoPayload | null,
    errorText?: string
  ): boolean {
    const codes: string[] = [];
    if (interaction && Array.isArray(interaction.errors)) {
      for (const entry of interaction.errors) {
        if (entry && typeof entry === 'object' && entry.code !== undefined) {
          codes.push(String(entry.code).toUpperCase());
        }
      }
    }
    if (interaction?.error && typeof interaction.error === 'object' && interaction.error.code !== undefined) {
      codes.push(String(interaction.error.code).toUpperCase());
    }
    if (
      codes.some((c) =>
        [
          'RESOURCE_EXHAUSTED',
          '429',
          'PERMISSION_DENIED',
          '403',
          'UNAUTHENTICATED',
          '401',
          'INVALID_ARGUMENT',
          '400',
          'FAILED_PRECONDITION',
          'SAFETY',
          'PROHIBITED_CONTENT',
        ].includes(c)
      )
    ) {
      return true;
    }
    const combined = `${errorText || ''} ${interaction ? extractInteractionError(interaction, '') : ''}`.toLowerCase();
    return /rate limit|resource_exhausted|requests per day|quota exceeded|too many requests|upgrade your tier|billing|safety|prohibited|policy|blocked|permission denied|invalid argument/.test(
      combined
    );
  }

  async function saveInteractionVideoToFile(
    interaction: InteractionVideoPayload,
    outputFilePath: string
  ): Promise<VideoFileInspection> {
    let videoDataBase64: string | undefined = interaction.output_video?.data;
    let videoUri: string | undefined = interaction.output_video?.uri;

    if (!videoDataBase64 && !videoUri && Array.isArray(interaction.steps)) {
      for (const step of interaction.steps) {
        if (String(step?.type || '').toLowerCase() === 'user_input') continue;
        if (Array.isArray(step.content)) {
          for (const item of step.content) {
            if (item.type === 'video') {
              if (item.data) videoDataBase64 = item.data;
              if (item.uri) videoUri = item.uri;
            }
          }
        }
      }
    }

    if (!videoDataBase64 && !videoUri && Array.isArray(interaction.outputs)) {
      for (const item of interaction.outputs) {
        if (item.type === 'video') {
          if (item.data) videoDataBase64 = item.data;
          if (item.uri) videoUri = item.uri;
        }
      }
    }

    let rawBuffer: Buffer | null = null;
    if (videoDataBase64) {
      rawBuffer = Buffer.from(videoDataBase64, 'base64');
    } else if (videoUri) {
      const apiKey = getSanitizedGeminiApiKey();
      const separator = videoUri.includes('?') ? '&' : '?';
      const downloadUrl = videoUri.startsWith('http')
        ? `${videoUri}${separator}key=${encodeURIComponent(apiKey)}`
        : videoUri;
      const downloadRes = await fetch(downloadUrl, {
        headers: { 'x-goog-api-key': apiKey },
        redirect: 'follow',
        signal: AbortSignal.timeout(120000),
      });
      if (!downloadRes.ok) {
        throw new Error(`Failed to retrieve generated video stream (${downloadRes.status}).`);
      }
      const arrBuf = await downloadRes.arrayBuffer();
      rawBuffer = Buffer.from(arrBuf);
    }

    if (!rawBuffer || rawBuffer.length < 8192) {
      const detail = extractInteractionError(interaction, '');
      throw new Error(
        detail
          ? `Video generation completed without a valid video payload: ${detail}`
          : `Video generation returned an empty or truncated video payload (${rawBuffer?.length || 0} bytes).`
      );
    }

    fs.writeFileSync(outputFilePath, rawBuffer);
    const inspection = await inspectPlayableVideoFile(outputFilePath);
    if (!inspection.valid) {
      try {
        fs.unlinkSync(outputFilePath);
      } catch {
        // ignore cleanup
      }
      throw new Error(
        inspection.reason || 'Generated video file was unreadable or contained 0 playable frames.'
      );
    }
    return inspection;
  }

  interface PoseBindingPayload {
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

  async function buildPoseConditionedPayloadAsync(
    ai: GoogleGenAI,
    selectedPoses: PoseBindingPayload[]
  ): Promise<{
    imageParts: Array<{ type: 'image'; mime_type: string; data: string }>;
    resolvedRefs: Array<{
      image: ResolvedRefImage;
      name: string;
      poseLabel: string;
      lock: ReferenceImageFidelityLock | null;
    }>;
    bindingsText: string;
    auditCharacters: AuditRequestBody['characters'];
  }> {
    const capped = selectedPoses.slice(0, 5);
    const resolvedEntries = await Promise.all(
      capped.map(async (pose) => {
        const resolvedImg = await resolveCharacterImageBytesAsync(pose.imageUrl);
        const visionLock = resolvedImg ? await inspectReferenceImageLock(ai, resolvedImg) : null;
        return { pose, resolvedImg, visionLock };
      })
    );

    const imageParts: Array<{ type: 'image'; mime_type: string; data: string }> = [];
    const resolvedRefs: Array<{
      image: ResolvedRefImage;
      name: string;
      poseLabel: string;
      lock: ReferenceImageFidelityLock | null;
    }> = [];
    const bindingsLines: string[] = [];
    const seenChars = new Map<string, AuditRequestBody['characters'][number]>();

    resolvedEntries.forEach(({ pose, resolvedImg, visionLock }) => {
      const poseLabel = (pose.poseLabel || `Pose ${pose.poseIndex + 1}`).trim();
      let refTag = '';
      if (resolvedImg) {
        imageParts.push({
          type: 'image',
          mime_type: resolvedImg.mimeType,
          data: resolvedImg.data,
        });
        resolvedRefs.push({
          image: resolvedImg,
          name: pose.name,
          poseLabel,
          lock: visionLock,
        });
        refTag = `Character Reference Image #${imageParts.length}`;
      } else {
        console.warn(`Unable to resolve reference image for pose "${pose.name}" (${poseLabel}).`);
      }

      const combinedPoseMeta = `${pose.honorificRole} ${pose.visualDescription} ${pose.attireRules}`;
      const isPoseSriVaishnaviteWoman =
        combinedPoseMeta.toLowerCase().includes('sri vaishnavite') &&
        (combinedPoseMeta.includes('Saree / Vastram:') ||
          combinedPoseMeta.includes('Blouse & Pallu:') ||
          combinedPoseMeta.includes('Traditional Status:') ||
          combinedPoseMeta.includes('Forehead ONLY, No Body Markings'));

      const visionDetailLines = visionLock
        ? `- EXACT RENDERING STYLE IN REFERENCE IMAGE (DO NOT CHANGE): ${visionLock.visualStyle}
- EXACT FACE, HAIR & MARKINGS IN REFERENCE IMAGE (100% LOCKED): ${visionLock.faceAndHead}
- EXACT CLOTHING & JEWELRY IN REFERENCE IMAGE (100% LOCKED): ${visionLock.attireAndJewelry}
- EXACT HANDHELD OBJECT(S) IN REFERENCE IMAGE (100% IMMUTABLE: NEVER ALTER, DROP, OR SWAP): ${visionLock.handheldObjects}`
        : `- Exact Appearance: ${pose.visualDescription}
- Mandatory Attire: ${pose.attireRules}`;

      bindingsLines.push(
        `[${refTag ? `${refTag}, ` : ''}ZERO-DEVIATION IDENTITY & HANDHELD OBJECT LOCK for "${pose.name}" (${pose.honorificRole}), Pose: "${poseLabel}"]:
- ABSOLUTE VISUAL TRUTH: ${refTag || 'The attached reference portrait'} takes 100% priority over any text. Keep this EXACT person identical in face, age, skin tone, hair/beard/headwear, forehead tilak/markings, garments, jewelry, rendering style, AND every exact object held in their hand(s).
${visionDetailLines}
- Demeanor: ${pose.demeanorRules}${
          isPoseSriVaishnaviteWoman
            ? "\n- MANDATORY SRI VAISHNAVITE WOMEN'S SREECHURNAM LOCK: Render ONLY the exact white shallow V-chevron base between the eyebrows with the single slender deep crimson-red tapered vertical line strictly on the FOREHEAD ONLY; strictly ZERO tall white U-arms and strictly ZERO markings anywhere else on the neck, arms, chest, or body."
            : ''
        }`
      );

      if (!seenChars.has(pose.charId)) {
        seenChars.set(pose.charId, {
          charId: pose.charId,
          name: pose.name,
          honorificRole: pose.honorificRole,
          visualDescription: pose.visualDescription,
          attireRules: pose.attireRules,
          demeanorRules: pose.demeanorRules,
          imageUrl: pose.imageUrl,
        });
      }
    });

    return {
      imageParts,
      resolvedRefs,
      bindingsText: bindingsLines.join('\n\n'),
      auditCharacters: Array.from(seenChars.values()),
    };
  }

  function escapeFfmpegDrawtext(raw: string): string {
    return raw
      .replace(/\\/g, '\\\\')
      .replace(/:/g, '\\:')
      .replace(/'/g, "\\'")
      .replace(/%/g, '\\%')
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 160);
  }

  interface ExtraReferenceImagePayload {
    dataUrl: string;
    label?: string;
  }

  function parseExtraReferenceImages(
    raw: unknown
  ): Array<{ mimeType: string; data: string; label: string }> {
    if (!Array.isArray(raw)) return [];
    const results: Array<{ mimeType: string; data: string; label: string }> = [];
    for (const item of raw.slice(0, 4)) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as ExtraReferenceImagePayload;
      if (typeof rec.dataUrl !== 'string') continue;
      const trimmed = rec.dataUrl.trim();
      const match = trimmed.match(
        /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\r\n]+)$/i
      );
      if (!match) continue;
      const mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
      const base64Data = match[2].replace(/[\r\n]+/g, '');
      if (base64Data.length < 32 || base64Data.length > 5_500_000) continue;
      const rawLabel = typeof rec.label === 'string' ? rec.label : '';
      const label = rawLabel.replace(/[\r\n]+/g, ' ').trim().slice(0, 80) || `Reference ${results.length + 1}`;
      results.push({ mimeType, data: base64Data, label });
    }
    return results;
  }

  // 3B. Generate a Short Scene Clip for a Multi-Scene Video Project (Strictly 5s / 8s / 10s / 15s)
  app.post('/api/projects/clips/generate', async (req: Request, res: Response) => {
    try {
      const caller = await verifyAuthorizedStudioCaller(req);
      const ai = getGenAIClient();

      const {
        fileKey,
        title,
        category,
        visualPreset,
        scenePrompt,
        selectedPoses = [],
        extraReferenceImages = [],
        aspectRatio = '16:9',
        duration = '8s',
        resolution = '1080p',
        modelTier,
        mandatoryStyleDirective,
        restrictedTerms,
        loopMode,
        variantIndex,
        farewellStyle = 'blessing_mudra',
        plainWhiteBg = false,
        holoboxHeightCm,
        includeShadows,
        holoboxShadowMode,
        exactBlueprintVerified = false,
      } = req.body as {
        fileKey: string;
        title: string;
        category: string;
        visualPreset: string;
        scenePrompt: string;
        selectedPoses?: PoseBindingPayload[];
        extraReferenceImages?: ExtraReferenceImagePayload[];
        aspectRatio?: '16:9' | '9:16';
        duration?:
          | '3s' | '4s' | '5s' | '6s' | '7s' | '8s' | '9s' | '10s' | '11s' | '12s' | '13s' | '14s' | '15s'
          | '16s' | '17s' | '18s' | '19s' | '20s' | '21s' | '22s' | '23s' | '24s' | '25s' | '26s' | '27s' | '28s' | '29s' | '30s';
        resolution?: SupportedVideoResolution;
        modelTier?: 'fast_lite' | 'standard_hd' | 'pro_4k';
        mandatoryStyleDirective?: string;
        restrictedTerms?: string[];
        loopMode?: HoloBoxClipMode;
        variantIndex?: number;
        farewellStyle?: 'blessing_mudra' | 'farewell_namaste';
        includeShadows?: boolean;
        holoboxShadowMode?: HoloBoxShadowMode;
        plainWhiteBg?: boolean;
        holoboxHeightCm?: number;
        exactBlueprintVerified?: boolean;
      };

      const parsedExtraRefs = parseExtraReferenceImages(extraReferenceImages);

      if (!fileKey || !/^(?:vid_[0-9]+|proj_[0-9]+_clip_[0-9]+(?:_v[0-9]+)?)$/.test(fileKey)) {
        res.status(400).json({ error: 'Invalid deterministic video clip fileKey.' });
        return;
      }

      const allowedDurations = [
        '3s', '4s', '5s', '6s', '7s', '8s', '9s', '10s', '11s', '12s', '13s', '14s', '15s',
        '16s', '17s', '18s', '19s', '20s', '21s', '22s', '23s', '24s', '25s', '26s', '27s', '28s', '29s', '30s',
      ] as const;
      if (!allowedDurations.includes(duration)) {
        res.status(400).json({
          error:
            'Clip duration must be an exact length between 3s and 30s (e.g., 7s, 14s, 22s, 30s). Assemble longer films from multiple scenes in the project timeline.',
        });
        return;
      }

      const { imageParts, resolvedRefs, bindingsText, auditCharacters } =
        await buildPoseConditionedPayloadAsync(ai, selectedPoses);

      // Temple Guideline verification is now performed inside Level 1 Exact Text Architect.
      // Only run the fallback audit here when called outside the verified Level 1 -> Level 2 flow.
      const audit = exactBlueprintVerified
        ? {
            approved: true,
            summary: 'Verified during Level 1 Exact Text drafting.',
            violatedRule: '',
          }
        : await runCuratorialGuardrailAudit(ai, {
            title,
            category,
            visualPreset,
            scenePrompt,
            characters: auditCharacters,
            mandatoryStyleDirective,
            restrictedTerms,
          });

      if (!audit.approved) {
        res.status(422).json({
          error: `Curatorial Guardrail Rejected: ${audit.violatedRule}. ${audit.summary}`,
          audit,
        });
        return;
      }

      const resolvedHoloBoxMode: HoloBoxClipMode | null = isValidHoloBoxClipMode(loopMode)
        ? loopMode
        : null;
      const isLoopClip = Boolean(resolvedHoloBoxMode);
      const isRepeatingLoop = resolvedHoloBoxMode
        ? isRepeatingHoloBoxLoopMode(resolvedHoloBoxMode)
        : false;
      const isTransitionClip = resolvedHoloBoxMode
        ? isTransitionHoloBoxMode(resolvedHoloBoxMode)
        : false;
      const resolvedVariant =
        typeof variantIndex === 'number' && variantIndex >= 1 && variantIndex <= 3
          ? Math.round(variantIndex)
          : 1;
      const isPlainWhiteHoloBox = isPlainWhiteHoloBoxRequest({
        isLoopClip,
        visualPreset,
        scenePrompt,
        plainWhiteBg,
      });
      const resolvedShadowMode = resolveHoloBoxShadowMode(
        holoboxShadowMode,
        includeShadows,
        'right'
      );
      const resolvedAspectRatio: '16:9' | '9:16' = isLoopClip
        ? '9:16'
        : aspectRatio === '9:16'
          ? '9:16'
          : '16:9';
      const resolvedDuration = isTransitionClip
        ? '3s'
        : isLoopClip
          ? '5s'
          : duration;
      const resolvedModelTier: 'fast_lite' | 'standard_hd' | 'pro_4k' | null =
        modelTier === 'fast_lite' || modelTier === 'standard_hd' || modelTier === 'pro_4k'
          ? modelTier
          : null;
      const tierResolution: SupportedVideoResolution | undefined =
        resolvedModelTier === 'fast_lite'
          ? '720p'
          : resolvedModelTier === 'pro_4k'
            ? '4k'
            : resolvedModelTier === 'standard_hd'
              ? '1080p'
              : undefined;
      const resolvedResolution = resolveVideoResolution(tierResolution || resolution, '1080p');

      // HoloBox 3D Transparent LCD: Pure #FFFFFF back wall + grounded contact/L-shadow + 3/4 depth lighting.
      const presetGuide = isPlainWhiteHoloBox
        ? VISUAL_PRESET_DESCRIPTIONS.holobox_pure_white
        : VISUAL_PRESET_DESCRIPTIONS[visualPreset] ||
          VISUAL_PRESET_DESCRIPTIONS.sandstone_deepam_cinema;

      const loopShadowRule = buildHoloBoxLightingAndShadowPrompt(resolvedShadowMode);

      const aiBeta = getGenAIClient('v1beta');
      const primaryRef = resolvedRefs[0] || null;
      const primaryPoseMeta = selectedPoses[0];
      const resolvedHeightCm = (() => {
        const explicit =
          typeof holoboxHeightCm === 'number' && Number.isFinite(holoboxHeightCm)
            ? holoboxHeightCm
            : typeof primaryPoseMeta?.holoboxHeightCm === 'number' &&
                Number.isFinite(primaryPoseMeta.holoboxHeightCm)
              ? primaryPoseMeta.holoboxHeightCm
              : null;
        if (explicit !== null) return Math.max(80, Math.min(180, Math.round(explicit)));
        return inferDefaultHoloBoxHeightCm(
          `${primaryPoseMeta?.poseLabel || ''} ${primaryPoseMeta?.demeanorRules || ''} ${scenePrompt || ''}`
        );
      })();

      const primaryHandheldLock =
        primaryRef?.lock?.handheldObjects ||
        'Every exact object held in the character’s hand(s) in the attached reference image';

      const canonicalAnchorDims = getTargetVideoDimensions(
        resolvedAspectRatio,
        resolvedResolution === '4k' ? '1080p' : resolvedResolution
      );

      // Build aspect-matched pixel-locked keyframe(s) so gemini-omni-1.2-flash animates
      // the EXACT person & handheld object(s) pinned to the exact HoloBox floor line, height, and grounded shadow.
      let finalVideoImageParts: Array<{ type: 'image'; mime_type: string; data: string }> = [
        ...imageParts,
      ];
      let imageRoleHeader = '';

      let savedAnchorFilePath: string | undefined;

      // Cross-scene project continuity: automatically carry background, lighting, props & spatial placement
      // from earlier scenes in the same project (for multi-scene narrative projects, not pure-white HoloBox loops).
      const parsedProjectClip = parseProjectClipFromFileKey(fileKey);
      const projectContinuity =
        !isLoopClip && !isPlainWhiteHoloBox && parsedProjectClip
          ? await buildProjectSceneContinuityContext({
              ai,
              projectId: parsedProjectClip.projectId,
              currentClipId: parsedProjectClip.clipId,
              idToken: caller.idToken,
              currentTitle: title,
              currentScenePrompt: scenePrompt,
              selectedCharacterNames: resolvedRefs.map((r) => r.name),
            })
          : null;

      if (isLoopClip && primaryRef) {
        let loopAnchor: ResolvedRefImage | null = null;
        const alreadyFullBody = primaryRef.lock?.isFullBodyVisible !== false;

        // First attempt: deterministic pixel-exact HoloBox canonical frame directly from the locked pose image
        // (zero AI redrawing -> 100% identical starting frame & grounded 3D shadow across ALL clips of this character!)
        if (alreadyFullBody) {
          const directCanonical = await buildHoloBoxCanonicalFrame(primaryRef.image, {
            targetWidth: canonicalAnchorDims.width,
            targetHeight: canonicalAnchorDims.height,
            targetHeightCm: resolvedHeightCm,
            isPortraitSquare: false,
            shadowMode: resolvedShadowMode,
          });
          if (directCanonical?.borderHasLightBg) {
            loopAnchor = directCanonical.frame;
          }
        }

        // If the portrait isn't full-body or had a colored/scene backdrop, compose full-body pure white first
        // and THEN deterministically pin it to the exact same floor line (93%), life-size height & grounded shadow!
        if (!loopAnchor) {
          const composed = await composeExactOpeningKeyframe({
            imageAi: aiBeta,
            referenceImages: [
              { image: primaryRef.image, name: primaryRef.name, lock: primaryRef.lock },
            ],
            aspectRatio: '9:16',
            isLoopClip: true,
            isPlainWhiteHoloBox: true,
            holoboxShadowMode: resolvedShadowMode,
            scenePrompt,
            presetGuide,
          });
          if (composed) {
            const normalizedComposed = await buildHoloBoxCanonicalFrame(composed, {
              targetWidth: canonicalAnchorDims.width,
              targetHeight: canonicalAnchorDims.height,
              targetHeightCm: resolvedHeightCm,
              isPortraitSquare: false,
              shadowMode: resolvedShadowMode,
            });
            loopAnchor = normalizedComposed?.frame || composed;
          }
        }

        if (!loopAnchor) {
          const fallbackPad = await buildHoloBoxCanonicalFrame(primaryRef.image, {
            targetWidth: canonicalAnchorDims.width,
            targetHeight: canonicalAnchorDims.height,
            targetHeightCm: resolvedHeightCm,
            isPortraitSquare: false,
            shadowMode: resolvedShadowMode,
          });
          loopAnchor = fallbackPad?.frame || primaryRef.image;
        }

        // Persist the exact canonical anchor frame on disk for zero-jump FFmpeg anchor-pinning
        try {
          const anchorCandidatePath = path.resolve(GENERATED_VIDEOS_DIR, `${fileKey}_anchor.png`);
          if (anchorCandidatePath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
            fs.writeFileSync(anchorCandidatePath, Buffer.from(loopAnchor.data, 'base64'));
            savedAnchorFilePath = anchorCandidatePath;
          }
        } catch {
          // Non-fatal: makeSeamlessLoopVideo falls back to Frame 0 extraction
        }

        const useSingleAnchorImageToVideo =
          resolvedHoloBoxMode === 'listening' || resolvedHoloBoxMode === 'idle';

        if (useSingleAnchorImageToVideo) {
          // Single-Frame Image-to-Video for Listening/Idle loops: avoids 2-identical-keyframe
          // interpolation stalls/0-frame collapses on quiet closed-mouth loops while our FFmpeg
          // anchor-pinned post-processor seamlessly blends start & end back to this exact anchor.
          finalVideoImageParts = [
            { type: 'image', mime_type: loopAnchor.mimeType, data: loopAnchor.data },
          ];

          imageRoleHeader = `EXACT ANCHOR IMAGE-TO-VIDEO HOLOBOX ANIMATION (IMAGE 1 = EXACT OPENING & CLOSING POSE):
- IMAGE 1 is the EXACT starting frame (t = 0.0s) of this ${resolvedDuration} video. Animate smoothly and continuously for the full ${resolvedDuration} with natural living motion, returning gently to the exact Image 1 upright neutral stance by the final 0.5 seconds.
- LOCKED CAMERA: Keep the camera stationary (zero zoom, zero pan, zero vertical shift, zero reframing) so feet remain on the exact same floor line, figure height stays consistent, and the grounded contact/L-shadow stays anchored identically across clips.
- ZERO IDENTITY OR PROP DRIFT (NON-NEGOTIABLE): The person in EVERY SINGLE FRAME MUST remain 100% IDENTICAL to Image 1, exact same face, age, skin tone, hair/beard/headwear, forehead markings/tilak, exact same clothes/colors/draping/jewelry, exact same 3/4 Rembrandt form lighting, AND exact same handheld object(s): [${primaryHandheldLock}].
- STRICTLY FORBIDDEN: NEVER alter, drop, swap, morph, resize, duplicate, or add ANY handheld object; NEVER cast a shadow onto the open pure #FFFFFF back wall behind the torso/head; NEVER add a grey studio floor slab; NEVER cut off feet or let knees/robes touch the left/right edges.`;
        } else {
          // Exact 2-Frame Keyframe Interpolation: Image 1 = Starting Frame (t=0s), Image 2 = Ending Frame (t=end)
          finalVideoImageParts = [
            { type: 'image', mime_type: loopAnchor.mimeType, data: loopAnchor.data },
            { type: 'image', mime_type: loopAnchor.mimeType, data: loopAnchor.data },
          ];

          imageRoleHeader = `EXACT 2-KEYFRAME PIXEL-LOCKED HOLOBOX ANIMATION (IMAGE 1 = EXACT FIRST FRAME, IMAGE 2 = EXACT FINAL FRAME):
- IMAGE 1 is the EXACT starting frame (t = 0.0s) and IMAGE 2 is the EXACT ending frame (t = ${resolvedDuration}) of this ${resolvedDuration} video.
- ANIMATE DIRECTLY ON THIS EXACT IMAGE from Image 1 smoothly back to Image 2. Keep the camera 100% locked and frozen (zero zoom, zero pan, zero vertical shift, zero reframing) so feet stay pinned on the exact same floor line, figure height never changes, and the grounded contact/L-shadow stays anchored identically across clips.
- ZERO IDENTITY OR PROP DRIFT (NON-NEGOTIABLE): The person in EVERY SINGLE FRAME MUST remain 100% IDENTICAL to Image 1 and Image 2, exact same face, age, skin tone, hair/beard/headwear, forehead markings/tilak, exact same clothes/colors/draping/jewelry, exact same 3/4 Rembrandt form lighting, AND exact same handheld object(s): [${primaryHandheldLock}].
- STRICTLY FORBIDDEN: NEVER alter, drop, swap, morph, resize, duplicate, or add ANY handheld object; NEVER cast a shadow onto the open pure #FFFFFF back wall behind the torso/head; NEVER add a grey studio floor slab; NEVER cut off feet or let knees/robes touch the left/right edges.`;
        }
      } else if (!isLoopClip && resolvedRefs.length > 0 && isPlainWhiteHoloBox) {
        // Plain-White HoloBox Introduction / Scene Video:
        // Uses the EXACT same deterministic floor line (93%), life-size height, >=10% safe margins,
        // pure #FFFFFF back wall & grounded contact/L-shadow anchor as Avatar Clips for seamless kiosk switching!
        let openingAnchor: ResolvedRefImage | null = null;
        if (resolvedRefs.length === 1 && primaryRef && primaryRef.lock?.isFullBodyVisible !== false) {
          const directCanonical = await buildHoloBoxCanonicalFrame(primaryRef.image, {
            targetWidth: canonicalAnchorDims.width,
            targetHeight: canonicalAnchorDims.height,
            targetHeightCm: resolvedHeightCm,
            isPortraitSquare: false,
            shadowMode: resolvedShadowMode,
          });
          if (directCanonical?.borderHasLightBg) {
            openingAnchor = directCanonical.frame;
          }
        }

        if (!openingAnchor) {
          const composed = await composeExactOpeningKeyframe({
            imageAi: aiBeta,
            referenceImages: resolvedRefs.map((r) => ({
              image: r.image,
              name: r.name,
              lock: r.lock,
            })),
            aspectRatio: resolvedAspectRatio,
            isLoopClip: false,
            isPlainWhiteHoloBox: true,
            holoboxShadowMode: resolvedShadowMode,
            scenePrompt,
            presetGuide,
          });
          if (composed) {
            const normalizedComposed = await buildHoloBoxCanonicalFrame(composed, {
              targetWidth: canonicalAnchorDims.width,
              targetHeight: canonicalAnchorDims.height,
              targetHeightCm: resolvedRefs.length === 1 ? resolvedHeightCm : 165,
              isPortraitSquare: false,
              shadowMode: resolvedShadowMode,
            });
            openingAnchor = normalizedComposed?.frame || composed;
          }
        }

        if (openingAnchor) {
          const remainingSlots = Math.max(0, 6 - 1);
          const rawRefs = imageParts.slice(0, remainingSlots);
          finalVideoImageParts = [
            { type: 'image', mime_type: openingAnchor.mimeType, data: openingAnchor.data },
            ...rawRefs,
          ];
          imageRoleHeader = `EXACT HOLOBOX TRANSPARENT-LCD OPENING KEYFRAME + CANONICAL CHARACTER IDENTITY LOCK:
- IMAGE 1 is the EXACT OPENING FRAME (Frame 1) calibrated to the HoloBox floor line (93%), safe margins, pure #FFFFFF back wall, and grounded 3D contact/L-shadow, begin animating directly from Image 1 with a 100% locked stationary camera (zero zoom, zero pan, zero reframing).
- IMAGE 2${rawRefs.length > 1 ? ` through IMAGE ${1 + rawRefs.length}` : ''} are the EXACT GROUND-TRUTH CHARACTER & HANDHELD OBJECT REFERENCES.
- ABSOLUTE ZERO-DEVIATION RULE: Every character MUST remain 100% IDENTICAL to Image 1 across ALL frames, exact same scale, exact same floor position, exact same grounded shadow placement, exact same face, clothing, markings, and exact same handheld object(s) in the exact same hand(s).`;
        }
      } else if (!isLoopClip && resolvedRefs.length > 0) {
        // Low-credit Lite tier skips Stage 1 keyframe synthesis and runs fast direct reference conditioning.
        // Standard HD runs Stage 1 (gemini-nano-banana-2.1, 1K); Pro 4K upgrades Stage 1 to gemini-nano-banana-3 (2K).
        const openingKeyframe =
          resolvedModelTier === 'fast_lite'
            ? null
            : await composeExactOpeningKeyframe({
                imageAi: aiBeta,
                referenceImages: resolvedRefs.map((r) => ({
                  image: r.image,
                  name: r.name,
                  lock: r.lock,
                })),
                aspectRatio: resolvedAspectRatio,
                isLoopClip: false,
                isPlainWhiteHoloBox: false,
                scenePrompt,
                presetGuide,
                continuityContext: projectContinuity,
                highQualityPro: resolvedModelTier === 'pro_4k',
              });

        if (openingKeyframe) {
          // Image 1 = exact Opening Frame; Images 2..N = raw canonical reference portraits (reserve 1 slot if prior continuity frame applies)
          const reserveContinuitySlot = projectContinuity?.visualReferenceFrame ? 1 : 0;
          const remainingSlots = Math.max(0, 6 - 1 - reserveContinuitySlot);
          const rawRefs = imageParts.slice(0, remainingSlots);
          finalVideoImageParts = [
            { type: 'image', mime_type: openingKeyframe.mimeType, data: openingKeyframe.data },
            ...rawRefs,
          ];
          let continuityImgLine = '';
          if (projectContinuity?.visualReferenceFrame && finalVideoImageParts.length < 6) {
            finalVideoImageParts.push({
              type: 'image',
              mime_type: projectContinuity.visualReferenceFrame.mimeType,
              data: projectContinuity.visualReferenceFrame.data,
            });
            continuityImgLine = `\n- IMAGE ${finalVideoImageParts.length} is the PRIOR SCENE ENVIRONMENT & SPATIAL PLACEMENT CONTINUITY REFERENCE (${projectContinuity.visualReferenceLabel}) — preserve its exact temple/set architecture, lighting direction, color palette, background props, and left/right spatial geography while keeping every character 100% identical to Image 1 and their character reference(s).`;
          }
          imageRoleHeader = `EXACT OPENING KEYFRAME + CANONICAL CHARACTER IDENTITY LOCK:
- IMAGE 1 is the EXACT OPENING FRAME (Frame 1) of this scene, begin animating directly from Image 1 with smooth, natural continuity.
- IMAGE 2${rawRefs.length > 1 ? ` through IMAGE ${1 + rawRefs.length}` : ''} are the EXACT GROUND-TRUTH CHARACTER & HANDHELD OBJECT REFERENCES.${continuityImgLine}
- ABSOLUTE ZERO-DEVIATION RULE: Every character MUST remain 100% IDENTICAL to Image 1 and their reference portrait(s) across ALL frames, exact same face, age, skin tone, hair/beard/headwear, forehead tilak/markings, clothing/colors/draping/jewelry, rendering style, AND every exact handheld object in the exact same hand(s). NEVER change, drop, swap, morph, or add handheld objects.`;
        } else {
          let continuityImgLine = '';
          if (projectContinuity?.visualReferenceFrame && finalVideoImageParts.length < 6) {
            finalVideoImageParts.push({
              type: 'image',
              mime_type: projectContinuity.visualReferenceFrame.mimeType,
              data: projectContinuity.visualReferenceFrame.data,
            });
            continuityImgLine = `\n- IMAGE ${finalVideoImageParts.length} is the PRIOR SCENE ENVIRONMENT & SPATIAL PLACEMENT CONTINUITY REFERENCE (${projectContinuity.visualReferenceLabel}) — match its exact set architecture, lighting direction, color palette, and left/right spatial geography.`;
          }
          imageRoleHeader = `ABSOLUTE ZERO-DEVIATION CHARACTER & HANDHELD OBJECT LOCK:
- The attached character reference image(s) are the 100% GROUND TRUTH for every character's exact face, markings, clothes, rendering style, and exact handheld object(s).${continuityImgLine}
- NEVER redesign, restyle, age/de-age, or change the person or anything held in their hand(s) in any frame.`;
        }
      } else if (!isLoopClip && resolvedRefs.length === 0 && projectContinuity?.visualReferenceFrame) {
        // Character-free narrative scene continuing in the same set as a prior scene:
        // attach the prior scene's closing frame purely as environment/lighting/spatial-placement continuity reference.
        finalVideoImageParts = [
          {
            type: 'image',
            mime_type: projectContinuity.visualReferenceFrame.mimeType,
            data: projectContinuity.visualReferenceFrame.data,
          },
        ];
        imageRoleHeader = `PRIOR SCENE ENVIRONMENT & SPATIAL PLACEMENT CONTINUITY REFERENCE (${projectContinuity.visualReferenceLabel}):
- IMAGE 1 is the closing visual reference from the immediately preceding scene in this project.
- Preserve its EXACT physical architecture, stone/wood textures, lighting direction, time of day, color grading, background props, and left/right spatial placement of recurring crowd/people while filming the NEW scene action described below as a fresh continuous shot (smooth cinematic motion, NOT a frozen still).
- Do NOT introduce any unmentioned featured saint, acharya, or catalog character.`;
      }

      const speakingVariantChoreography =
        resolvedVariant === 2
          ? 'VARIANT 2 (WARM EMPHASIS): Natural conversational lip/mouth movement with one gentle affirming head inclination (~3 degrees) around 2.0s–3.2s, warm lively eyes, then smoothly returning to the exact Image 2 neutral closed-mouth poise by 4.5s.'
          : resolvedVariant === 3
            ? 'VARIANT 3 (COMPOSED STORYTELLING): Warm expressive discourse with a subtle serene shoulder lift and gentle conversational micro-pause around 3.0s, smiling eyes, then smoothly settling back to the exact Image 2 neutral closed-mouth poise by 4.5s.'
            : 'VARIANT 1 (CALM DISCOURSE): Steady, dignified natural lip/mouth movement with calm rhythmic breathing and centered poised head posture, smoothly returning to the exact Image 2 neutral closed-mouth poise by 4.5s.';

      const listeningVariantChoreography =
        resolvedVariant === 2
          ? 'VARIANT 2 (THOUGHTFUL ATTENTION): Continuous living 5-second attentive listening animation. Mouth remains softly closed in a warm welcoming smile. Show visible natural breathing across the chest and shoulders, bright open eyes with 2 natural blinks, a graceful empathetic head inclination (~4 degrees) with subtle receptive nod between 1.4s and 3.4s, and soft natural settling of garments before returning smoothly to the opening upright neutral poise by 4.5s–5.0s.'
          : resolvedVariant === 3
            ? 'VARIANT 3 (WARM ENCOURAGING PRESENCE): Continuous living 5-second attentive listening animation. Mouth remains softly closed in a gentle encouraging smile. Show visible calm rhythmic chest/shoulder breathing, bright alert eyes with 2 natural blinks, a warm subtle eyebrow lift of interest and gentle forward head inclination around 1.8s–3.5s, and soft natural posture settle returning smoothly to the opening upright poise by 4.5s–5.0s.'
            : 'VARIANT 1 (ATTENTIVE NOD): Continuous living 5-second attentive listening animation. Mouth remains softly closed in a warm welcoming smile. Show visible calm rhythmic chest/shoulder breathing throughout all 5 seconds, bright open eyes looking directly at the visitor with 2 natural blinks, and a clear gracious slow nod of understanding between 1.6s and 3.3s before returning smoothly to the opening upright neutral poise by 4.5s–5.0s.';

      const sharedHoloBoxLockBlock = `${loopShadowRule}
- EXACT ANCHOR CONTINUITY: Keep the open background strictly pure #FFFFFF (RGB 255,255,255) with NO temple walls, NO pillars, NO grey studio floor slab, and NO back-wall shadows, matching Image 1's exact grounded shadow placement and 3/4 depth lighting.
- LOCKED FULL-BODY FRAMING & SAFE MARGINS: Camera is 100% locked and stationary matching Image 1, keep 100% of the character from top of head/turban to BOTH COMPLETE FEET inside safe margins (>=10% white left/right, >=7% below feet, >=6% above head). NEVER crop feet, NEVER touch edges, NEVER zoom or shift size.`;

      const loopDirection =
        resolvedHoloBoxMode === 'idle'
          ? `\nMANDATORY FULL-BODY 9:16 HOLOBOX IDLE LOOP REQUIREMENTS (NO VISITOR PRESENT: SEAMLESS 5s):
${sharedHoloBoxLockBlock}
- DISTINCT CALM LIVING IDLE PRESENCE (NOT ACTIVE LISTENING): The figure is serenely at rest when nobody is standing at the kiosk. Render smooth, continuous 5-second living motion with visible slow rhythmic chest/shoulder breathing, gentle subtle weight balance, 2 relaxed natural blinks (eyes clearly open 95%+ of the clip, peaceful soft gaze), and natural subtle garment drape. Mouth stays calmly closed with a serene neutral expression, NO talking and NO active nodding.
- PRESERVE HANDHELD OBJECTS 100%: Keep hands and any handheld object [${primaryHandheldLock}] completely intact and unchanged.
- EXACT ZERO-JUMP LOOP: Start directly on Image 1 and settle smoothly back into the exact Image 1 neutral stance by 4.5s–5.0s.`
          : resolvedHoloBoxMode === 'speaking'
            ? `\nMANDATORY FULL-BODY 9:16 HOLOBOX SPEAKING LOOP REQUIREMENTS (VARIANT ${resolvedVariant} OF 3: SEAMLESS 5s):
${sharedHoloBoxLockBlock}
- EYES OPEN & DIRECT EYE CONTACT (NON-NEGOTIABLE): Eyes MUST stay clearly OPEN, bright, alert, and looking directly at the camera for 95%+ of the clip (only 1–2 quick natural blinks under 0.2s).
- ${speakingVariantChoreography}
- PRESERVE HANDHELD OBJECTS 100%: Keep hands and any handheld object [${primaryHandheldLock}] completely intact, identical, and steady in the exact same hand(s): NEVER deform, drop, or morph held items.
- EXACT ZERO-JUMP LOOP: Begin smoothly from Image 1 (t=0s, neutral poised frame) and settle cleanly back into Image 2 by t=4.5s–5.0s so repeating or shuffling variants never jumps.`
            : resolvedHoloBoxMode === 'listening'
              ? `\nMANDATORY FULL-BODY 9:16 HOLOBOX LISTENING LOOP REQUIREMENTS (VARIANT ${resolvedVariant} OF 3: SEAMLESS 5s):
${sharedHoloBoxLockBlock}
- EYES OPEN & DIRECT EYE CONTACT (NON-NEGOTIABLE): Eyes MUST stay clearly OPEN, bright, alert, and looking directly at the camera for 95%+ of the clip (only 2 quick natural blinks under 0.2s).
- ${listeningVariantChoreography}
- PRESERVE HANDHELD OBJECTS 100%: Keep hands and any handheld object [${primaryHandheldLock}] completely intact and identical in the exact same hand(s).
- FULL 5-SECOND CONTINUOUS VIDEO: Animate smoothly across the entire 5.0 seconds from Image 1 and settle gracefully back into the Image 1 neutral stance by t=4.5s–5.0s so repeating never jumps.`
              : resolvedHoloBoxMode === 'transition_idle_to_listening'
                ? `\nMANDATORY 3-SECOND STATE TRANSITION (IDLE -> LISTENING: VISITOR APPROACHES HOLOBOX):
${sharedHoloBoxLockBlock}
- SMOOTH 3s BRIDGE MOTION: Start on Image 1 in serene calm idle stillness. Around 0.5s, the figure visibly notices a visitor stepping up to the HoloBox, gently lifting their gaze directly into the camera lens, brightening their eyes, taking a subtle welcoming breath, and settling warmly into an attentive welcoming smile by 2.6s–3.0s matching Image 2. Mouth stays closed. Keep hands and [${primaryHandheldLock}] completely unchanged.`
                : resolvedHoloBoxMode === 'transition_listening_to_speaking'
                  ? `\nMANDATORY 3-SECOND STATE TRANSITION (LISTENING -> SPEAKING: PREPARES TO ANSWER):
${sharedHoloBoxLockBlock}
- SMOOTH 3s BRIDGE MOTION: Start on Image 1 in calm attentive listening poise. Smoothly inhale gently, lift chin and eyebrows ever so slightly with warm composed readiness to answer, give a tiny gracious acknowledging nod, and settle smoothly into Image 2 ready to speak. Keep eyes wide open on camera and keep [${primaryHandheldLock}] completely unchanged.`
                  : resolvedHoloBoxMode === 'transition_speaking_to_listening'
                    ? `\nMANDATORY 3-SECOND STATE TRANSITION (SPEAKING -> LISTENING: FINISHES ANSWER):
${sharedHoloBoxLockBlock}
- SMOOTH 3s BRIDGE MOTION: Start on Image 1 finishing the final syllable of a warm spoken answer. Gently close the mouth into a serene welcoming smile, relax the shoulders slightly with a brief respectful micro-nod, and settle smoothly back into attentive listening poise matching Image 2. Keep eyes wide open on camera and keep [${primaryHandheldLock}] completely unchanged.`
                    : resolvedHoloBoxMode === 'greeting_namaste'
                      ? `\nMANDATORY 5-SECOND CONVERSATION OPENER: TRADITIONAL NAMASTE (ANJALI MUDRA: SCHOLAR-REVIEWABLE):
${sharedHoloBoxLockBlock}
- AUTHENTIC ANJALI MUDRA (NAMASTE) CHOREOGRAPHY: Start directly on Image 1 (t=0.0s, canonical neutral pose). Between 0.5s and 1.6s, smoothly and gracefully bring BOTH hands together at heart center in traditional Hindu Anjali Mudra (palms pressed neatly together, fingers straight and together pointing upward, thumbs near sternum, relaxed natural elbows) accompanied by a gentle respectful 6-degree bow of the head and a warm open-eyed welcoming smile. Hold the Namaste gracefully from 1.6s to 3.2s, then smoothly return hands and posture back to the exact canonical Image 2 pose by 4.6s–5.0s so it transitions seamlessly into Listening or Speaking.
- ANATOMICAL & CULTURAL PRECISION: Maintain exact 5 natural fingers per hand, exact garments/draping/tilak/identity, and pure #FFFFFF open background throughout.`
                      : resolvedHoloBoxMode === 'blessing_farewell'
                        ? `\nMANDATORY 5-SECOND CONVERSATION CLOSER: ${farewellStyle === 'farewell_namaste' ? 'FAREWELL NAMASTE (ANJALI MUDRA)' : 'ASHIRVADA / ABHAYA BLESSING MUDRA'} (SCHOLAR-REVIEWABLE):
${sharedHoloBoxLockBlock}
- ${
                            farewellStyle === 'farewell_namaste'
                              ? 'AUTHENTIC CLOSING NAMASTE CHOREOGRAPHY: Start directly on Image 1 (t=0.0s, canonical pose). Smoothly bring both palms neatly together at heart center in traditional Anjali Mudra with a warm gracious farewell bow and serene smile, hold gracefully from 1.7s to 3.3s, then smoothly return to exact Image 2 pose by 4.6s–5.0s.'
                              : 'AUTHENTIC ASHIRVADA / ABHAYA BLESSING MUDRA CHOREOGRAPHY: Start directly on Image 1 (t=0.0s, canonical pose). Between 0.5s and 1.6s, smoothly raise the RIGHT hand to chest/shoulder height in a traditional serene Hindu blessing mudra (open upright palm facing forward toward the visitor, fingers gracefully together and straight, warm compassionate smile, eyes open looking warmly at visitor), while keeping the left hand and any held object calm and steady. Hold the blessing gracefully from 1.6s to 3.3s, then smoothly lower the right hand back to the exact canonical Image 2 pose by 4.6s–5.0s.'
                          }
- ANATOMICAL & CULTURAL PRECISION: Maintain exact 5 natural fingers per hand, exact garments/draping/tilak/identity, and pure #FFFFFF open background throughout.`
                        : isPlainWhiteHoloBox
                          ? `\nMANDATORY HOLOBOX 3D TRANSPARENT-LCD VIDEO REQUIREMENTS (STRICTLY ENFORCED):
${sharedHoloBoxLockBlock}`
                          : '';

      let extraRefPromptBlock = '';
      if (!isLoopClip && parsedExtraRefs.length > 0) {
        const availableSlots = Math.max(0, 6 - finalVideoImageParts.length);
        const usableExtraRefs = parsedExtraRefs.slice(0, availableSlots);
        if (usableExtraRefs.length > 0) {
          const startIdx = finalVideoImageParts.length + 1;
          usableExtraRefs.forEach((extraRef) => {
            finalVideoImageParts.push({
              type: 'image',
              mime_type: extraRef.mimeType,
              data: extraRef.data,
            });
          });
          const labelLines = usableExtraRefs
            .map(
              (extraRef, i) =>
                `- IMAGE ${startIdx + i}: User-attached scene visual reference ("${extraRef.label}") for environment, prop, lighting, or composition guidance.`
            )
            .join('\n');
          extraRefPromptBlock = `\nADDITIONAL USER-ATTACHED SCENE REFERENCE IMAGES (USE FOR ENVIRONMENT/COMPOSITION/PROPS WITHOUT ALTERING CHARACTER IDENTITY):\n${labelLines}\n`;
        }
      }

      const hasLockedCharacters = Boolean(bindingsText && resolvedRefs.length > 0);
      const exactAllowedCastNames = Array.from(new Set(resolvedRefs.map((r) => r.name))).join(', ');
      const requestedTotalSec = Math.max(
        3,
        Math.min(30, Number.parseInt(String(resolvedDuration).replace(/s$/i, ''), 10) || 8)
      );
      const segmentPlan = isLoopClip
        ? [requestedTotalSec]
        : planContinuousClipSegments(requestedTotalSec);
      const isContinuousMultiPart = segmentPlan.length > 1;
      const firstSegmentDuration = `${segmentPlan[0]}s`;

      // Extract quoted spoken dialogue and partition it across continuous segments with ZERO overlap
      // so Turn 1 only sees Turn 1's exact words and never rushes, skips, or repeats across Parts 1..3.
      const spokenDialogue = !isLoopClip ? extractPrimarySpokenDialogue(scenePrompt) : null;
      const dialoguePlan = spokenDialogue
        ? splitDialogueAcrossSegments(spokenDialogue.fullDialogue, segmentPlan)
        : [];
      const turn1SpokenLine = dialoguePlan[0] || '';
      const turn1ScenePrompt =
        spokenDialogue && turn1SpokenLine
          ? buildSegmentScopedScenePrompt(scenePrompt, spokenDialogue, turn1SpokenLine)
          : scenePrompt;

      const continuousOpeningNote = isContinuousMultiPart
        ? `CONTINUOUS SINGLE-TAKE PART 1 OF ${segmentPlan.length} (0s–${segmentPlan[0]}s of ${requestedTotalSec}s): Deliver this opening ${segmentPlan[0]}s with smooth, continuous, pause-free flow — ZERO random pauses, ZERO hesitation — ending cleanly in continuous motion ready for Part 2 (no cut, no fade out${turn1SpokenLine ? ', and speak ONLY the Part 1 verbatim dialogue above — do NOT speak later sentences or loop back' : ''}).\n\n`
        : '';

      const continuityPromptSection = projectContinuity?.promptBlock
        ? `SET CONTINUITY (MATCH ESTABLISHED ARCHITECTURE/LIGHTING ONLY WHERE CONSISTENT WITH THE EXACT SCENE TEXT):\n${projectContinuity.promptBlock}\n\n`
        : '';

      const isQuietSingleAnchorLoop =
        isLoopClip && (resolvedHoloBoxMode === 'listening' || resolvedHoloBoxMode === 'idle');

      // Fast reliable 720p synthesis for quiet 5s listening/idle loops (~23s vs 55s-300s+ at 1080p);
      // makeSeamlessLoopVideo then upscales cleanly via Lanczos to canonicalAnchorDims (e.g. 1080x1920)
      // pinned to the native-resolution canonical anchor PNG.
      const videoGenerationResolution: SupportedVideoResolution = isQuietSingleAnchorLoop
        ? '720p'
        : resolvedResolution;

      const buildTurn1CompiledPrompt = (correctiveRetryNote?: string): string => {
        if (isQuietSingleAnchorLoop) {
          const subjectLabel = primaryRef?.name || title || 'the person in Image 1';
          const customNoteMatch = turn1ScenePrompt.match(/Additional direction:\s*([^.\n]+(?:\.[^.\n]+)?)/i);
          const extraDirection = customNoteMatch?.[1]?.trim()
            ? ` Additional direction: ${customNoteMatch[1].trim()}.`
            : '';
          const shadowSummary =
            resolvedShadowMode === 'none'
              ? 'pure #FFFFFF background with no shadows'
              : 'pure #FFFFFF background matching Image 1 subtle grounded shadow beneath the feet';
          const motionDirective =
            resolvedHoloBoxMode === 'idle'
              ? 'Calm living 5-second idle presence: gentle rhythmic chest and shoulder breathing, bright open eyes with 2 natural blinks, relaxed serene closed-mouth expression, subtle natural posture balance, returning smoothly to the exact Image 1 upright stance by 4.5s–5.0s.'
              : resolvedVariant === 2
                ? 'Warm attentive 5-second listening animation: gentle rhythmic chest and shoulder breathing, bright open eyes looking directly at the camera with 2 natural blinks, warm closed-mouth smile, a graceful receptive head tilt (~4 degrees) and light affirming nod around 1.5s–3.4s, returning smoothly to the exact Image 1 upright posture by 4.5s–5.0s.'
                : resolvedVariant === 3
                  ? 'Encouraging attentive 5-second listening animation: gentle rhythmic chest and shoulder breathing, bright alert eyes looking directly at the camera with 2 natural blinks, warm closed-mouth encouraging smile, subtle eyebrow lift and slight receptive forward lean around 1.8s–3.5s, returning smoothly to the exact Image 1 upright posture by 4.5s–5.0s.'
                  : 'Warm attentive 5-second listening animation: gentle rhythmic chest and shoulder breathing across all 5 seconds, bright open eyes looking directly at the camera with 2 natural blinks, warm closed-mouth welcoming smile, and one clear slow gracious affirming head nod around 1.6s–3.3s, returning smoothly to the exact Image 1 upright posture by 4.5s–5.0s.';

          return `Locked stationary 9:16 full-body camera on ${shadowSummary}. Animate the exact person in Image 1 (${subjectLabel}) continuously for the full ${firstSegmentDuration}:
- ${motionDirective}${extraDirection}
- Keep the exact face, age, skin tone, hair/headwear, forehead markings/tilak, garments, feet pinned on the floor line, lighting, pure #FFFFFF background, and handheld object(s) [${primaryHandheldLock}] 100% identical to Image 1 across every frame.${correctiveRetryNote ? `\n- ${correctiveRetryNote}` : ''}`;
        }

        const speechBlock = turn1SpokenLine
          ? `${buildVerbatimSpeechDirective(turn1SpokenLine, {
              segmentSec: segmentPlan[0],
              partIndex: 0,
              totalParts: segmentPlan.length,
              correctiveRetryNote,
            })}\n\n`
          : '';
        return `${speechBlock}${imageRoleHeader ? `${imageRoleHeader}\n\n` : ''}${
          bindingsText
            ? `LOCKED CHARACTER CATALOG CAST (${exactAllowedCastNames} — KEEP 100% IDENTICAL TO ATTACHED REFERENCE IMAGE(S)):\n${bindingsText}\n\n`
            : 'NO CATALOG CHARACTERS SELECTED: Render ONLY what is explicitly written in the exact scene text below. Do NOT invent any unmentioned characters.\n\n'
        }${continuityPromptSection}${extraRefPromptBlock}${continuousOpeningNote}EXACT VIDEO GENERATION TEXT ("${title}" · ${firstSegmentDuration} take — FOLLOW LITERALLY):
${turn1ScenePrompt}${loopDirection}

${
  isLoopClip
    ? 'FINAL LOCK: Keep the exact person, face, clothes, markings, handheld object(s), pure #FFFFFF open back wall with Image 1/Image 2 grounded shadow and 3/4 depth lighting, fixed floor line, and wide-open attentive eyes.'
    : isPlainWhiteHoloBox
      ? 'FINAL LOCK: Execute ONLY the exact scene text above with ONLY the attached catalog character(s). Keep the exact character(s), exact handheld object(s), pure #FFFFFF open background, locked stationary camera, fixed floor line, and full head-to-feet safe margins.'
      : hasLockedCharacters
        ? `FINAL LOCK: Render EXACTLY and ONLY the exact scene text above with ONLY the attached catalog cast (${exactAllowedCastNames}). Keep every character and handheld object 100% identical to Image 1 and their reference portrait(s). Do not add unrequested people, props, or text overlays.`
        : `FINAL LOCK: Render EXACTLY and ONLY the exact scene text above. Do not insert any unmentioned characters, crowds, props, or text overlays.`
}`;
      };

      const compiledPrompt = buildTurn1CompiledPrompt();

      const inputParts: Array<
        | { type: 'image'; mime_type: string; data: string }
        | { type: 'text'; text: string }
      > = [...finalVideoImageParts, { type: 'text', text: compiledPrompt }];

      const interaction = (await aiBeta.interactions.create(
        {
          model: 'gemini-omni-1.2-flash',
          input: inputParts,
          background: true,
          store: true,
          stream: false,
          response_format: {
            type: 'video',
            aspect_ratio: resolvedAspectRatio,
            duration: firstSegmentDuration,
            resolution: videoGenerationResolution,
          },
        },
        { timeout: 60000 }
      )) as unknown as InteractionVideoPayload;

      const status = String(interaction.status || '').toLowerCase();
      if (
        status === 'failed' ||
        status === 'cancelled' ||
        status === 'incomplete' ||
        status === 'budget_exceeded'
      ) {
        throw new Error(
          extractInteractionError(interaction, `Video generation ${status || 'failed'}.`)
        );
      }

      if (!interaction.id && status !== 'completed') {
        throw new Error('Video generation job did not return an interaction ID.');
      }

      // Multi-part continuous clip (16s–30s): register state machine so /api/projects/clips/poll
      // seamlessly chains Turn 2 (& Turn 3 for 26s–30s) with per-part verbatim dialogue & audio verification!
      if (isContinuousMultiPart && interaction.id) {
        const rootId = interaction.id;
        const continuousJob: ContinuousClipJob = {
          rootInteractionId: rootId,
          activeInteractionId: rootId,
          lastCompletedInteractionId: rootId,
          prevSegmentCompletedInteractionId: '',
          fileKey,
          aspectRatio: resolvedAspectRatio,
          resolution: resolvedResolution,
          plainWhiteBg: isPlainWhiteHoloBox,
          segmentPlan,
          currentSegmentIndex: 0,
          totalTargetSec: requestedTotalSec,
          accumulatedDurationSec: 0,
          tempPaths: [],
          title,
          scenePrompt,
          spokenDialogue,
          dialoguePlan: [...dialoguePlan],
          lastSpokenTail: '',
          segmentRetryCounts: {},
          bestSegmentAttempt: {},
          usedTailCompletionExtension: false,
          turn1ImageParts: finalVideoImageParts.slice(0, 6),
          turn1CompiledPromptBuilder: buildTurn1CompiledPrompt,
          bindingsText,
          exactAllowedCastNames,
          characterRefParts: imageParts.slice(0, 6),
          presetGuide,
          mandatoryStyleDirective:
            mandatoryStyleDirective ||
            'Maintain authentic Sattvic Hindu temple aesthetics, accurate traditional Indian garments, and respectful framing.',
          status: 'in_progress',
          isAdvancing: false,
          phaseText: `Rendering continuous ${requestedTotalSec}s clip · Part 1 of ${segmentPlan.length} (0–${segmentPlan[0]}s)...`,
          startedAt: Date.now(),
        };
        continuousClipRegistry.set(rootId, continuousJob);

        if (status === 'completed') {
          const outputFilePath = path.resolve(GENERATED_VIDEOS_DIR, `${fileKey}.mp4`);
          if (outputFilePath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
            continuousJob.isAdvancing = true;
            void advanceContinuousClipJob(continuousJob, interaction, outputFilePath);
          }
        }

        res.json({
          status: 'in_progress',
          interactionId: rootId,
          fileKey,
          phaseText: continuousJob.phaseText,
          complianceNote: audit.summary,
        });
        return;
      }

      const loopRetryMeta: LoopInteractionMeta | null =
        isLoopClip && resolvedHoloBoxMode
          ? {
              mode: resolvedHoloBoxMode,
              isRepeatingLoop,
              anchorPath: savedAnchorFilePath,
              targetDurationSec: requestedTotalSec,
              targetWidth: canonicalAnchorDims.width,
              targetHeight: canonicalAnchorDims.height,
              aspectRatio: resolvedAspectRatio,
              resolution: resolvedResolution,
              generationResolution: videoGenerationResolution,
              singleAnchorImage: finalVideoImageParts[0],
              retryPrompt: compiledPrompt,
              characterName: primaryRef?.name || title,
              startedAt: Date.now(),
            }
          : null;

      if (status === 'completed') {
        const outputFilePath = path.resolve(GENERATED_VIDEOS_DIR, `${fileKey}.mp4`);
        if (!outputFilePath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
          res.status(400).json({ error: 'Invalid destination clip path.' });
          return;
        }
        await saveInteractionVideoToFile(interaction, outputFilePath);
        const meta = isLoopClip
          ? await makeSeamlessLoopVideo(outputFilePath, {
              anchorImagePath: savedAnchorFilePath,
              isOneShotBridge: !isRepeatingLoop,
              targetDurationSec: requestedTotalSec,
              targetWidth: canonicalAnchorDims.width,
              targetHeight: canonicalAnchorDims.height,
            })
          : isPlainWhiteHoloBox
            ? await postProcessHoloBoxWhiteVideo(outputFilePath)
            : await probeVideoMetadata(outputFilePath);
        res.json({
          status: 'completed',
          videoUrl: `/api/videos/stream/${fileKey}`,
          interactionId: interaction.id || '',
          durationSec: meta.durationSec,
          complianceNote: audit.summary,
        });
        return;
      }

      if (!interaction.id) {
        throw new Error('Video generation job did not return an interaction ID.');
      }

      if (loopRetryMeta) {
        loopInteractionRegistry.set(interaction.id, loopRetryMeta);
      } else if (isPlainWhiteHoloBox) {
        plainWhiteInteractionRegistry.add(interaction.id);
      }

      // Register single-part spoken clips (3s–15s) for automatic verbatim speech, pause, & end-cutoff verification
      if (!isLoopClip && turn1SpokenLine) {
        singleClipSpeechVerifyRegistry.set(interaction.id, {
          expectedLine: turn1SpokenLine,
          requestedSec: segmentPlan[0],
          aspectRatio: resolvedAspectRatio,
          resolution: resolvedResolution,
          duration: firstSegmentDuration,
          imageParts: finalVideoImageParts.slice(0, 6),
          buildPrompt: buildTurn1CompiledPrompt,
          plainWhiteBg: isPlainWhiteHoloBox,
          startedAt: Date.now(),
        });
      }

      res.json({
        status: 'in_progress',
        interactionId: interaction.id,
        fileKey,
        complianceNote: audit.summary,
      });
    } catch (err: unknown) {
      console.error('Project clip generation error:', err);
      const { status, message } = formatGeminiRouteError(err, 'Scene clip generation failed.');
      res.status(status).json({ error: message });
    }
  });

  // 3C. AI Reprompt / Video-to-Video Edit an Existing Scene Clip (Strictly Guardrailed)
  app.post('/api/projects/clips/reprompt', async (req: Request, res: Response) => {
    try {
      await verifyAuthorizedStudioCaller(req);
      const ai = getGenAIClient();

      const {
        sourceFileKey,
        targetFileKey,
        previousInteractionId,
        title,
        category,
        visualPreset,
        originalScenePrompt,
        editInstruction,
        selectedPoses = [],
        extraReferenceImages = [],
        aspectRatio = '16:9',
        duration = '8s',
        resolution = '1080p',
        modelTier,
        plainWhiteBg = false,
        mandatoryStyleDirective,
        restrictedTerms,
      } = req.body as {
        sourceFileKey?: string;
        targetFileKey: string;
        previousInteractionId?: string;
        title: string;
        category: string;
        visualPreset: string;
        originalScenePrompt: string;
        editInstruction: string;
        selectedPoses?: PoseBindingPayload[];
        extraReferenceImages?: ExtraReferenceImagePayload[];
        aspectRatio?: '16:9' | '9:16';
        duration?:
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
          | '15s';
        resolution?: SupportedVideoResolution;
        modelTier?: 'fast_lite' | 'standard_hd' | 'pro_4k';
        plainWhiteBg?: boolean;
        mandatoryStyleDirective?: string;
        restrictedTerms?: string[];
      };

      const parsedExtraRefs = parseExtraReferenceImages(extraReferenceImages);

      if (!targetFileKey || !/^proj_[0-9]+_clip_[0-9]+(?:_v[0-9]+)?$/.test(targetFileKey)) {
        res.status(400).json({ error: 'Invalid target clip fileKey.' });
        return;
      }

      if (!editInstruction || editInstruction.trim().length < 8) {
        res.status(400).json({
          error: 'Describe the specific edit or adjustment you want (at least 8 characters).',
        });
        return;
      }

      const parsedRepromptSec = Number.parseInt(String(duration || '8s').replace(/s$/i, ''), 10);
      const clampedRepromptSec = Number.isFinite(parsedRepromptSec)
        ? Math.max(3, Math.min(15, parsedRepromptSec))
        : 8;
      const safeDuration = `${clampedRepromptSec}s` as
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
        | '15s';
      const tierResolution: SupportedVideoResolution | undefined =
        modelTier === 'fast_lite'
          ? '720p'
          : modelTier === 'pro_4k'
            ? '4k'
            : modelTier === 'standard_hd'
              ? '1080p'
              : undefined;
      const resolvedResolution = resolveVideoResolution(tierResolution || resolution, '1080p');
      const isPlainWhiteHoloBox = isPlainWhiteHoloBoxRequest({
        visualPreset,
        scenePrompt: `${originalScenePrompt || ''} ${editInstruction || ''}`,
        plainWhiteBg,
      });

      const { imageParts, bindingsText, auditCharacters } =
        await buildPoseConditionedPayloadAsync(ai, selectedPoses);

      // Mandatory Strict Guardrail Audit on original scene + reprompt edit instruction
      const combinedAuditPrompt = `${originalScenePrompt || ''}\n\nREQUESTED CLIP EDIT / REPROMPT: ${editInstruction.trim()}`;
      const audit = await runCuratorialGuardrailAudit(ai, {
        title,
        category,
        visualPreset,
        scenePrompt: combinedAuditPrompt,
        characters: auditCharacters,
        mandatoryStyleDirective,
        restrictedTerms,
      });

      if (!audit.approved) {
        res.status(422).json({
          error: `Curatorial Guardrail Rejected Edit: ${audit.violatedRule}. ${audit.summary}`,
          audit,
        });
        return;
      }

      const presetGuide = isPlainWhiteHoloBox
        ? VISUAL_PRESET_DESCRIPTIONS.holobox_pure_white
        : VISUAL_PRESET_DESCRIPTIONS[visualPreset] ||
          VISUAL_PRESET_DESCRIPTIONS.sandstone_deepam_cinema;

      const holoboxWhiteEditLock = isPlainWhiteHoloBox
        ? '\nHOLOBOX 3D TRANSPARENT-LCD LOCK: Keep the open background behind the torso/head 100% pure even #FFFFFF (ZERO back-wall shadow, ZERO grey studio floor slab), preserve the exact grounded contact shadow at the feet (and horizontal-to-vertical L-shadow if present) and 3/4 Rembrandt depth lighting, locked stationary camera, fixed floor line, and full head-to-feet figure cleanly inside >=10% white margins.'
        : '';

      const combinedRepromptImages: Array<{ type: 'image'; mime_type: string; data: string }> = [
        ...imageParts,
        ...parsedExtraRefs.slice(0, Math.max(0, 6 - imageParts.length)).map((ref) => ({
          type: 'image' as const,
          mime_type: ref.mimeType,
          data: ref.data,
        })),
      ];
      const extraEditNote =
        parsedExtraRefs.length > 0
          ? `\nUSER-ATTACHED VISUAL REFERENCE IMAGES: ${parsedExtraRefs.map((r) => r.label).join(', ')} (use for visual/environment guidance while keeping character identity locked).`
          : '';

      const compiledEditPrompt = bindingsText
        ? `ABSOLUTE #1 PRIORITY: ZERO-DEVIATION CHARACTER & HANDHELD OBJECT LOCK (STRICTLY ENFORCED):
The attached reference image(s) are the ABSOLUTE VISUAL GROUND TRUTH. Keep every character 100% IDENTICAL to their attached reference image, exact same face, age, skin tone, hair/beard/headwear, forehead markings/tilak, garments/colors/jewelry, rendering style, AND every exact object held in their hand(s). NEVER change, drop, swap, morph, or add handheld objects.

LOCKED CHARACTER REFERENCES FOR THIS REVISION:
${bindingsText}

ORIGINAL SCENE CONTEXT ("${title}"):
${originalScenePrompt}

REQUESTED EDIT TO APPLY TO THE EXISTING VIDEO CLIP:
${editInstruction.trim()}${extraEditNote}${holoboxWhiteEditLock}

ENVIRONMENT DIRECTION (BACKGROUND ONLY: NEVER ALTER CHARACTER IDENTITY OR HANDHELD OBJECTS):
${presetGuide}
${mandatoryStyleDirective || 'Maintain authentic Sattvic Hindu temple aesthetics and respectful framing.'}`
        : `VIDEO REVISION (NO CATALOG CHARACTERS SELECTED):
Preserve visual continuity with the existing video clip and apply ONLY the requested edit below. Do NOT introduce any unmentioned featured saint, acharya, or catalog character.

ORIGINAL SCENE CONTEXT ("${title}"):
${originalScenePrompt}

REQUESTED EDIT TO APPLY TO THE EXISTING VIDEO CLIP:
${editInstruction.trim()}${extraEditNote}${holoboxWhiteEditLock}

ENVIRONMENT DIRECTION:
${presetGuide}
${mandatoryStyleDirective || 'Maintain authentic Sattvic Hindu temple aesthetics and respectful framing.'}`;

      const aiBeta = getGenAIClient('v1beta');
      let interaction: InteractionVideoPayload | null = null;

      // Path 1: Multi-turn edit via previous_interaction_id when available
      if (previousInteractionId && previousInteractionId.trim().length >= 5) {
        try {
          const multiTurnInput: Array<
            | { type: 'image'; mime_type: string; data: string }
            | { type: 'text'; text: string }
          > = [...combinedRepromptImages, { type: 'text', text: compiledEditPrompt }];

          interaction = (await aiBeta.interactions.create(
            {
              model: 'gemini-omni-1.2-flash',
              previous_interaction_id: previousInteractionId.trim(),
              input: multiTurnInput,
              background: true,
              store: true,
              stream: false,
              response_format: {
                type: 'video',
                aspect_ratio: aspectRatio === '9:16' ? '9:16' : '16:9',
                duration: safeDuration,
                resolution: resolvedResolution,
              },
            },
            { timeout: 60000 }
          )) as unknown as InteractionVideoPayload;
        } catch (multiTurnErr) {
          console.warn(
            'Multi-turn reprompt fell back to direct video file edit:',
            multiTurnErr instanceof Error ? multiTurnErr.message : multiTurnErr
          );
          interaction = null;
        }
      }

      // Path 2: Direct Video-to-Video edit via Files API upload of existing clip MP4
      if (!interaction) {
        const existingSource = sourceFileKey ? resolveExistingVideoFile(sourceFileKey) : null;
        if (!existingSource) {
          throw new Error(
            'Source clip video is not cached on this instance for video-to-video editing. Please regenerate the clip first.'
          );
        }

        let uploadedFile = await aiBeta.files.upload({
          file: existingSource.filePath,
          config: { mimeType: 'video/mp4' },
        });
        let pollAttempts = 0;
        while (uploadedFile.state === 'PROCESSING' && pollAttempts < 30) {
          await new Promise((resolve) => setTimeout(resolve, 3000));
          uploadedFile = await aiBeta.files.get({ name: uploadedFile.name || '' });
          pollAttempts += 1;
        }
        if (uploadedFile.state === 'FAILED' || !uploadedFile.uri) {
          throw new Error('Failed to prepare source clip for AI video editing.');
        }

        const v2vInput: Array<
          | { type: 'video'; uri: string }
          | { type: 'image'; mime_type: string; data: string }
          | { type: 'text'; text: string }
        > = [
          { type: 'video', uri: uploadedFile.uri },
          ...combinedRepromptImages,
          { type: 'text', text: compiledEditPrompt },
        ];

        interaction = (await aiBeta.interactions.create(
          {
            model: 'gemini-omni-1.2-flash',
            input: v2vInput,
            background: true,
            store: true,
            stream: false,
            response_format: {
              type: 'video',
              aspect_ratio: aspectRatio === '9:16' ? '9:16' : '16:9',
              duration: safeDuration,
              resolution: resolvedResolution,
            },
          },
          { timeout: 60000 }
        )) as unknown as InteractionVideoPayload;
      }

      const status = String(interaction.status || '').toLowerCase();
      if (
        status === 'failed' ||
        status === 'cancelled' ||
        status === 'incomplete' ||
        status === 'budget_exceeded'
      ) {
        throw new Error(
          extractInteractionError(interaction, `Clip reprompt ${status || 'failed'}.`)
        );
      }

      if (status === 'completed') {
        const outputFilePath = path.resolve(GENERATED_VIDEOS_DIR, `${targetFileKey}.mp4`);
        if (!outputFilePath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
          res.status(400).json({ error: 'Invalid destination path.' });
          return;
        }
        await saveInteractionVideoToFile(interaction, outputFilePath);
        const meta = isPlainWhiteHoloBox
          ? await postProcessHoloBoxWhiteVideo(outputFilePath)
          : await probeVideoMetadata(outputFilePath);
        res.json({
          status: 'completed',
          videoUrl: `/api/videos/stream/${targetFileKey}`,
          interactionId: interaction.id || '',
          durationSec: meta.durationSec,
          complianceNote: audit.summary,
        });
        return;
      }

      if (!interaction.id) {
        throw new Error('Reprompt edit job did not return an interaction ID.');
      }

      if (isPlainWhiteHoloBox) {
        plainWhiteInteractionRegistry.add(interaction.id);
      }

      res.json({
        status: 'in_progress',
        interactionId: interaction.id,
        fileKey: targetFileKey,
        complianceNote: audit.summary,
      });
    } catch (err: unknown) {
      console.error('Project clip reprompt error:', err);
      const { status, message } = formatGeminiRouteError(err, 'Clip reprompt editing failed.');
      res.status(status).json({ error: message });
    }
  });

  // 3C-1. Level 1 Exact Video Generation Text Architect — Iteratively drafts and refines the exact
  // verbatim text blueprint that Level 2 video generation executes literally (never auto-generates video).
  app.post('/api/projects/flow-agent', async (req: Request, res: Response) => {
    try {
      const caller = await verifyAuthorizedStudioCaller(req);

      const {
        messages = [],
        project,
        scene,
        characters = [],
        referenceImages = [],
        mandatoryStyleDirective,
        restrictedTerms,
      } = req.body as {
        messages?: Array<{ role: 'user' | 'assistant'; content: string }>;
        project?: {
          title?: string;
          description?: string;
          category?: string;
          visualPreset?: string;
          aspectRatio?: string;
          targetDurationSec?: number;
        };
        scene?: {
          title?: string;
          currentPrompt?: string;
          duration?: string;
          durationSec?: number;
          hasVideo?: boolean;
          existingSceneTitles?: string[];
        };
        characters?: Array<{
          name: string;
          honorificRole?: string;
          poseLabel?: string;
          visualDescription?: string;
          attireRules?: string;
          demeanorRules?: string;
        }>;
        referenceImages?: ExtraReferenceImagePayload[];
        mandatoryStyleDirective?: string;
        restrictedTerms?: string[];
      };

      const cleanMessages = (Array.isArray(messages) ? messages : [])
        .filter(
          (m) =>
            m &&
            (m.role === 'user' || m.role === 'assistant') &&
            typeof m.content === 'string' &&
            m.content.trim().length > 0
        )
        .slice(-16)
        .map((m) => ({
          role: m.role,
          content: m.content.trim().slice(0, 20000),
        }));

      if (cleanMessages.length === 0) {
        res.status(400).json({ error: 'Please describe the scene or the change you want.' });
        return;
      }

      const parsedRefs = parseExtraReferenceImages(referenceImages);
      const safeChars = (Array.isArray(characters) ? characters : []).slice(0, 6);
      const selectedCharNames = safeChars.map((c) => c.name);
      const characterSummary =
        safeChars.length > 0
          ? safeChars
              .map(
                (c, i) =>
                  `${i + 1}. ${c.name} (${c.honorificRole || 'Heritage Character'}${
                    c.poseLabel ? `, pose: ${c.poseLabel}` : ''
                  }) — Appearance: ${(c.visualDescription || '').slice(0, 240)} | Attire: ${(
                    c.attireRules || ''
                  ).slice(0, 240)} | Demeanor: ${(c.demeanorRules || '').slice(0, 180)}`
              )
              .join('\n')
          : 'NONE SELECTED (0 Character Catalog entries attached). Do NOT include, name, or invent ANY catalog character, saint, acharya, or figure from the project title or synopsis unless the user explicitly asked for them in their message.';

      const presetGuide =
        (project?.visualPreset && VISUAL_PRESET_DESCRIPTIONS[project.visualPreset]) ||
        VISUAL_PRESET_DESCRIPTIONS.sandstone_deepam_cinema;

      const currentExactBlueprint = (scene?.currentPrompt || '').trim().slice(0, 20000);

      // Load prior scenes from Firestore (backend-only) purely for background/set lighting consistency
      // when the user is drafting a brand-new scene without specifying a new location.
      let priorScenesPromptContext = '';
      if (project?.title && project?.visualPreset !== 'holobox_pure_white') {
        try {
          const matchedProjectId = await findProjectIdByTitleAndHints({
            projectTitle: project.title,
            existingSceneTitles: scene?.existingSceneTitles,
            idToken: caller.idToken,
          });
          if (matchedProjectId) {
            const bundle = await fetchProjectWithPriorClips({
              projectId: matchedProjectId,
              currentSceneTitle: scene?.title || '',
              idToken: caller.idToken,
              maxPriorClips: 4,
            });
            if (bundle && bundle.priorClips.length > 0) {
              const summaryLines = bundle.priorClips.map((c) => {
                const charsTag =
                  c.characterNames.length > 0 ? c.characterNames.join(', ') : 'None';
                return `  - Scene ${c.sceneNumber} ("${c.title}") [Characters: ${charsTag}]: ${c.scenePrompt.slice(
                  0,
                  260
                )}`;
              });
              priorScenesPromptContext = `\nPRIOR SCENES IN THIS PROJECT (OPTIONAL SET/LIGHTING REFERENCE ONLY — DO NOT IMPORT UNSELECTED CHARACTERS OR UNREQUESTED PROPS):\n${summaryLines.join(
                '\n'
              )}\n`;
            }
          }
        } catch {
          // Non-fatal: continue without prior scenes context
        }
      }

      const systemInstruction = `You are the LEVEL 1 EXACT VIDEO BLUEPRINT ARCHITECT & GUIDELINE VERIFIER inside the Hindu Heritage Hall (Livermore Shiva-Vishnu Temple / HCCC) Video Studio.

HOW THIS TWO-LEVEL STUDIO WORKS (CRITICAL — READ CAREFULLY):
- LEVEL 1 (YOU): The user describes what they want, and you verify Temple Guidelines and produce the COMPLETE, EXACT, LITERAL Video Generation Text ("exactPrompt"). Level 2 displays your "exactPrompt" as READ-ONLY text — the user requests ALL changes through you here in Level 1 until every single word is exact.
- LEVEL 2 (SEPARATE BUTTON CLICKED BY USER): When the user is 100% happy with "exactPrompt", THEY click "Generate Video from Exact Text". The video generator executes ONLY what is literally written in "exactPrompt" (including every spoken word verbatim) and ONLY the selected Character Catalog cast attached to this scene.
- YOU NEVER GENERATE VIDEO YOURSELF. You ALWAYS return the complete updated "exactPrompt" whenever the user describes a scene or requests ANY change to the text.

STRICT EXACTNESS, VERBATIM SPEECH & ZERO-INVENTION RULES (NON-NEGOTIABLE):
1. LITERAL & SELF-CONTAINED BLUEPRINT: Every time you draft or revise "exactPrompt", write the COMPLETE, standalone, ready-to-render video generation text (not a diff, not notes, not commentary like "Here is your prompt"). What you put in "exactPrompt" is executed VERBATIM in Level 2.
2. VERBATIM SPOKEN DIALOGUE PRESERVATION & SMOOTH PACING (CRITICAL):
   - Whenever the user supplies spoken lines, narration, or dialogue, copy EVERY SINGLE WORD 100% VERBATIM inside double quotes "..." inside "exactPrompt". NEVER paraphrase, shorten, reword, reorder, or alter the user's exact spoken words unless they explicitly ask you to rewrite the speech.
   - ALWAYS describe delivery as smooth, continuous, well-paced speech with ZERO random pauses or awkward silences, finishing every spoken word cleanly before the clip ends. NEVER write words like "slowly", "pauses thoughtfully", "dramatic pause", "hesitates", or "unhurried" for spoken lines, as those cause awkward dead gaps and end cutoffs.
   - Clear studio delivery runs at ~3.95 syllables/sec (~2.2–2.5 normal words/sec, slower on long Sanskrit names like Ramanujacharya or Vishishtadvaita). Estimate "estimatedDurationSec" tightly from the syllable-weighted speech length + 1s clean margin (capped at 30s) so the clip has neither dead silence nor end cutoff. If the user's speech exceeds ~115 syllables (~65–70 words), preserve it verbatim AND briefly note in "reply" that splitting into 2 scenes will give the cleanest pacing.
3. ONLY WHAT IS IN THE TEXT + SELECTED CHARACTER CATALOG:
   - Selected Character Catalog entries for this scene: ${
     selectedCharNames.length > 0 ? selectedCharNames.join(', ') : 'NONE (0 catalog characters)'
   }.
   - If 0 catalog characters are selected: NEVER add, mention, or invent any saint, acharya, narrator, or catalog character (even if mentioned in the project title/synopsis). Include ONLY the exact environment, objects, or people the user explicitly described.
   - If catalog characters ARE selected: Include ONLY those selected catalog characters using their exact names, preserving their exact catalog face, markings/tilak, garments, and handheld objects unchanged. NEVER invent extra named characters, extra crowds, extra props, or extra actions that the user did not ask for.
4. SURGICAL BACK-AND-FORTH REVISIONS:
   - Look at "CURRENT EXACT GENERATION TEXT" below.
   - If it is EMPTY: Convert the user's description into a clear, concrete, literal, deterministic Exact Generation Text covering setting & lighting, subjects & placement, exact verbatim spoken lines (if any), calm motion & expressions, camera framing, and audio.
   - If "CURRENT EXACT GENERATION TEXT" is NON-EMPTY and the user asks for changes: Start directly from CURRENT EXACT GENERATION TEXT and modify ONLY what the user asked to change. Keep EVERY untouched sentence, spoken word, placement, lighting cue, and character detail 100% intact.
5. CURATORIAL GUIDELINE VERIFICATION (YOUR RESPONSIBILITY AT LEVEL 1): Enforce authentic Sattvic Hindu temple aesthetics, dignified posture, accurate traditional attire, and calm educational presentation. Never alter a catalog character's locked face, markings, attire, or handheld objects.
6. HOLOBOX RULE: If Visual Direction is "holobox_pure_white", enforce pure #FFFFFF background, locked stationary camera, full-body head-to-feet framing with safe margins.
7. SCENE BRAINSTORMING ONLY WHEN EXPLICITLY ASKED: Only populate "sceneIdeas" (and omit "exactPrompt") if the user explicitly asks to brainstorm/plan a list of multiple future scenes. For EVERYTHING else, ALWAYS return the complete updated "exactPrompt" and set "mode" to "blueprint_updated".

ACTIVE PROJECT CONTEXT:
- Project Title: ${(project?.title || 'Untitled Project').slice(0, 120)}
- Synopsis: ${(project?.description || 'None provided').slice(0, 350)}
- Category: ${project?.category || 'livermore_temple_history'}
- Visual Direction: ${project?.visualPreset || 'sandstone_deepam_cinema'} (${presetGuide.slice(0, 220)})
- Aspect Ratio: ${project?.aspectRatio || '16:9'}
- Studio Charter: ${(mandatoryStyleDirective || 'Reverent, educational, culturally accurate Sattvic presentation.').slice(0, 260)}

CURRENT SCENE STATE:
- Scene Title: ${(scene?.title || 'Untitled Scene').slice(0, 120)}
- Clip Duration Setting: ${scene?.duration || '8s'}
- Existing Scenes in Project: ${(scene?.existingSceneTitles || []).slice(0, 20).join(', ') || 'None'}

CURRENT EXACT GENERATION TEXT (LOCKED BASELINE TO REVISE WHEN NON-EMPTY):
${currentExactBlueprint || '(EMPTY — user has not drafted the exact generation text yet)'}
${priorScenesPromptContext}
SELECTED CHARACTER CATALOG CAST FOR THIS SCENE (ONLY ALLOWED CATALOG CHARACTERS):
${characterSummary}

${
  parsedRefs.length > 0
    ? `ATTACHED VISUAL REFERENCE IMAGES (${parsedRefs.length}): ${parsedRefs.map((r) => r.label).join(', ')}. Reflect their exact visual composition/environment accurately without altering catalog character identity.`
    : ''
}

JSON OUTPUT RULES:
- "mode": "blueprint_updated" whenever you drafted or revised "exactPrompt" (95% of turns), OR "ideas_only" when brainstorming multiple scenes, OR "answer_only" if the user asked a pure question without wanting any text change.
- "reply": 1–2 concise plain sentences telling the user what you drafted or changed (and that they can request any further changes here or click "Generate Video from Exact Text" when ready).
- "exactPrompt": The COMPLETE, exact, verbatim video generation text (required whenever mode is "blueprint_updated"; zero meta-commentary inside).
- "estimatedDurationSec": Integer from 3 to 30 estimating the EXACT ideal continuous clip length in seconds needed to play out the exact actions, verbatim dialogue (~2.2 words/sec + 2s), camera motion, and pacing naturally.
- "durationReason": Short 3–7 word reason for that estimated time (e.g., "66-word narration at calm studio pace").
- "changesMade": 1–4 short bullet strings listing the exact changes applied in this turn.
- "suggestedTitle": Optional concise title if the scene doesn't have a specific one yet or user asked to rename.
- "suggestedDuration": Exact string matching estimatedDurationSec ("3s" through "30s").`;

      const transcriptText = cleanMessages
        .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`)
        .join('\n\n');

      const latestUserMessage =
        [...cleanMessages].reverse().find((m) => m.role === 'user')?.content || '';

      const agentInputParts: Array<
        | { type: 'image'; mime_type: string; data: string }
        | { type: 'text'; text: string }
      > = [
        ...parsedRefs.map((r) => ({
          type: 'image' as const,
          mime_type: r.mimeType,
          data: r.data,
        })),
        {
          type: 'text',
          text: `Conversation history:\n${transcriptText}\n\nLatest user request:\n${latestUserMessage}\n\nProduce the complete updated Exact Video Generation Text with exact estimatedDurationSec (3-30) in strict JSON.`,
        },
      ];

      const exactDurationEnum = [
        '3s', '4s', '5s', '6s', '7s', '8s', '9s', '10s', '11s', '12s', '13s', '14s', '15s',
        '16s', '17s', '18s', '19s', '20s', '21s', '22s', '23s', '24s', '25s', '26s', '27s', '28s', '29s', '30s',
      ] as const;

      const ai = getGenAIClient();
      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        store: false,
        system_instruction: systemInstruction,
        input: agentInputParts,
        generation_config: {
          thinking_level: 'low',
        },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              mode: {
                type: 'string',
                enum: ['blueprint_updated', 'ideas_only', 'answer_only'],
              },
              reply: { type: 'string' },
              exactPrompt: { type: 'string' },
              estimatedDurationSec: { type: 'integer' },
              durationReason: { type: 'string' },
              changesMade: {
                type: 'array',
                items: { type: 'string' },
              },
              suggestedTitle: { type: 'string' },
              suggestedDuration: { type: 'string', enum: [...exactDurationEnum] },
              sceneIdeas: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    title: { type: 'string' },
                    prompt: { type: 'string' },
                    duration: { type: 'string', enum: [...exactDurationEnum] },
                  },
                  required: ['title', 'prompt', 'duration'],
                },
              },
            },
            required: ['mode', 'reply'],
          },
        },
      });

      const interactionPayload = interaction as unknown as InteractionVideoPayload;
      let textBlock = typeof interaction.output_text === 'string' ? interaction.output_text : '';

      if (!textBlock.trim() && Array.isArray(interactionPayload.outputs)) {
        const joinedOutputs = interactionPayload.outputs
          .filter((o) => o && o.type === 'text' && typeof o.text === 'string')
          .map((o) => o.text || '')
          .join('');
        if (joinedOutputs.trim()) {
          textBlock = joinedOutputs;
        }
      }

      if (!textBlock.trim() && Array.isArray(interactionPayload.steps)) {
        for (let i = interactionPayload.steps.length - 1; i >= 0; i -= 1) {
          const step = interactionPayload.steps[i];
          if (Array.isArray(step?.content)) {
            const joined = step.content
              .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
              .map((c) => c.text || '')
              .join('');
            if (joined.trim()) {
              textBlock = joined;
              break;
            }
          }
        }
      }

      let cleanedJson = textBlock
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

      if (!cleanedJson) {
        const detail = extractInteractionError(interactionPayload, '');
        throw new Error(detail || 'AI text architect returned an empty response. Please try again.');
      }

      // Defensive extraction if any prose wrapped the JSON object
      if (!cleanedJson.startsWith('{')) {
        const firstBrace = cleanedJson.indexOf('{');
        const lastBrace = cleanedJson.lastIndexOf('}');
        if (firstBrace !== -1 && lastBrace > firstBrace) {
          cleanedJson = cleanedJson.slice(firstBrace, lastBrace + 1);
        }
      }

      type ExactClipDuration = (typeof exactDurationEnum)[number];

      let parsed: {
        mode?: 'blueprint_updated' | 'ideas_only' | 'answer_only';
        reply?: string;
        exactPrompt?: string;
        suggestedPrompt?: string;
        estimatedDurationSec?: number;
        durationReason?: string;
        changesMade?: string[];
        suggestedTitle?: string;
        suggestedDuration?: ExactClipDuration;
        sceneIdeas?: Array<{ title: string; prompt: string; duration: ExactClipDuration }>;
      };

      try {
        parsed = JSON.parse(cleanedJson);
      } catch {
        parsed = {
          mode: 'blueprint_updated',
          reply: 'Updated the exact generation text on the right. Request any further changes here before generating.',
          exactPrompt: cleanedJson.slice(0, 20000),
        };
      }

      const rawExactPrompt = (parsed.exactPrompt || parsed.suggestedPrompt || '').trim();
      const finalExactPrompt = rawExactPrompt
        ? rawExactPrompt.slice(0, 20000)
        : parsed.mode === 'blueprint_updated' && currentExactBlueprint
          ? currentExactBlueprint.slice(0, 20000)
          : undefined;

      // Calibrate estimatedDurationSec deterministically from syllable-weighted speech when quoted dialogue exists
      const extractedAgentSpeech = finalExactPrompt
        ? extractPrimarySpokenDialogue(finalExactPrompt)
        : null;
      const speechIdealSec = extractedAgentSpeech
        ? computeIdealSpeechDurationSec(extractedAgentSpeech.fullDialogue)
        : null;

      let rawEstSec =
        typeof parsed.estimatedDurationSec === 'number' && Number.isFinite(parsed.estimatedDurationSec)
          ? Math.max(3, Math.min(30, Math.round(parsed.estimatedDurationSec)))
          : parsed.suggestedDuration &&
              (exactDurationEnum as readonly string[]).includes(parsed.suggestedDuration)
            ? Number.parseInt(parsed.suggestedDuration.replace(/s$/i, ''), 10)
            : undefined;

      if (speechIdealSec !== null) {
        // Lock spoken clips tightly to syllable-weighted speech duration so there are neither random pauses nor cutoffs
        rawEstSec = speechIdealSec;
      }

      const cleanDuration: ExactClipDuration | undefined = rawEstSec
        ? (`${rawEstSec}s` as ExactClipDuration)
        : undefined;

      const cleanIdeas = Array.isArray(parsed.sceneIdeas)
        ? parsed.sceneIdeas
            .slice(0, 4)
            .filter((s) => s && typeof s.title === 'string' && typeof s.prompt === 'string')
            .map((s) => ({
              title: s.title.trim().slice(0, 120),
              prompt: s.prompt.trim().slice(0, 20000),
              duration: ((exactDurationEnum as readonly string[]).includes(s.duration)
                ? s.duration
                : '8s') as ExactClipDuration,
            }))
        : [];

      // Verify Temple Guidelines right here in Level 1 BEFORE accepting the exact text into Level 2.
      let level1Audit: { approved: boolean; summary: string; violatedRule?: string } | undefined;
      if (finalExactPrompt) {
        level1Audit = await runCuratorialGuardrailAudit(ai, {
          title: parsed.suggestedTitle?.trim() || scene?.title || project?.title || 'Heritage Scene',
          category: project?.category || 'livermore_temple_history',
          visualPreset: project?.visualPreset || 'sandstone_deepam_cinema',
          scenePrompt: finalExactPrompt,
          characters: safeChars.map((c, idx) => ({
            charId: `flow_char_${idx}`,
            name: c.name,
            honorificRole: c.honorificRole || 'Heritage Character',
            visualDescription: c.visualDescription || '',
            attireRules: c.attireRules || '',
            demeanorRules: c.demeanorRules || '',
            imageUrl: '',
          })),
          mandatoryStyleDirective,
          restrictedTerms,
        });

        if (!level1Audit.approved) {
          res.json({
            mode: 'answer_only',
            reply: `Temple Guidelines paused this text update (${level1Audit.violatedRule || 'Curatorial Rule'}): ${level1Audit.summary} Tell me how you'd like to adjust the description and I'll update the exact text.`,
            exactPrompt: undefined,
            suggestedPrompt: undefined,
            action: 'none',
            guidelineVerified: false,
            audit: level1Audit,
            sceneIdeas: [],
          });
          return;
        }
      }

      const cleanChangesMade = Array.isArray(parsed.changesMade)
        ? parsed.changesMade
            .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
            .map((c) => c.trim().slice(0, 160))
            .slice(0, 4)
        : [];

      const cleanAction: 'apply_prompt' | 'none' = finalExactPrompt ? 'apply_prompt' : 'none';

      res.json({
        mode: parsed.mode || (finalExactPrompt ? 'blueprint_updated' : cleanIdeas.length > 0 ? 'ideas_only' : 'answer_only'),
        reply: (
          parsed.reply ||
          (finalExactPrompt
            ? 'Verified against Temple Guidelines and updated the exact generation text on the right. Request any changes here or click Generate Video when ready.'
            : 'Here are the scene details.')
        ).trim(),
        exactPrompt: finalExactPrompt,
        suggestedPrompt: finalExactPrompt,
        estimatedDurationSec: rawEstSec,
        durationReason: parsed.durationReason?.trim().slice(0, 100) || undefined,
        changesMade: cleanChangesMade,
        suggestedTitle: parsed.suggestedTitle?.trim().slice(0, 120) || undefined,
        suggestedDuration: cleanDuration,
        action: cleanAction,
        guidelineVerified: Boolean(level1Audit?.approved),
        complianceNote: level1Audit?.summary,
        audit: level1Audit,
        sceneIdeas: cleanIdeas,
      });
    } catch (err: unknown) {
      console.error('Flow agent error:', err);
      const { status, message } = formatGeminiRouteError(
        err,
        'Could not draft or update the exact generation text.'
      );
      res.status(status).json({ error: message });
    }
  });

  // =========================================================================
  // Verbatim Spoken Dialogue Extraction, Zero-Overlap Segment Partitioning,
  // Audio Transcription Verification (gemini-3.5-transcribe) & Alignment
  // =========================================================================
  interface ExtractedSpokenDialogue {
    fullDialogue: string;
    spans: Array<{ start: number; end: number; text: string }>;
  }

  function extractPrimarySpokenDialogue(scenePrompt: string): ExtractedSpokenDialogue | null {
    const raw = (scenePrompt || '').trim();
    if (!raw) return null;
    const regex = /"([^"]{10,20000})"|“([^”]{10,20000})”/g;
    const spans: Array<{ start: number; end: number; text: string }> = [];
    let match: RegExpExecArray | null;
    while ((match = regex.exec(raw)) !== null) {
      const inner = (match[1] || match[2] || '').trim();
      const wordCount = inner.split(/\s+/).filter(Boolean).length;
      if (wordCount >= 3) {
        spans.push({
          start: match.index,
          end: match.index + match[0].length,
          text: inner,
        });
      }
    }
    if (spans.length === 0) return null;
    const fullDialogue = spans.map((s) => s.text).join(' ').replace(/\s+/g, ' ').trim();
    return { fullDialogue, spans };
  }

  // Phonetic syllable-weighted speech estimator (handles English + Sanskrit multisyllabic names accurately)
  function estimateWordSyllables(rawWord: string): number {
    const clean = rawWord.toLowerCase().replace(/[^a-z]/g, '');
    if (!clean) return 0;
    if (clean.length <= 3) return 1;
    const trimmed = clean.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '');
    const vowelGroups = trimmed.match(/[aeiouy]{1,2}/g);
    return Math.max(1, vowelGroups ? vowelGroups.length : 1);
  }

  function estimateSpeechWeight(text: string): number {
    const words = text.trim().split(/\s+/).filter(Boolean);
    let weight = 0;
    for (const w of words) {
      weight += estimateWordSyllables(w);
      if (/[.!?]["'”’]?$/.test(w)) weight += 0.75;
      else if (/[,;:]["'”’]?$/.test(w)) weight += 0.35;
    }
    return Math.max(weight, words.length > 0 ? 1 : 0);
  }

  function computeIdealSpeechDurationSec(dialogueText: string): number {
    const weight = estimateSpeechWeight(dialogueText);
    if (weight <= 0) return 6;
    // ~3.95 syllable-weights/sec + 0.9s natural start/end breath margin
    return Math.max(3, Math.min(30, Math.ceil(weight / 3.95 + 0.9)));
  }

  interface SpeechPacingProfile {
    wordCount: number;
    syllableWeight: number;
    requiredSyllablesPerSec: number;
    requiredWordsPerSec: number;
    tempoBand: 'very_fast' | 'brisk' | 'balanced' | 'measured';
    pacingInstruction: string;
  }

  function computeSpeechPacingProfile(
    segmentLine: string,
    segmentSec: number,
    isFinalSegment: boolean
  ): SpeechPacingProfile {
    const words = segmentLine.trim().split(/\s+/).filter(Boolean);
    const wordCount = words.length;
    const syllableWeight = estimateSpeechWeight(segmentLine);
    // Reserve ~0.25s lead-in and ~0.45s clean end margin on final segments (0.25s on mid segments)
    const endBuffer = isFinalSegment ? 0.55 : 0.30;
    const effectiveSpeakSec = Math.max(1.4, segmentSec - 0.25 - endBuffer);
    const requiredSyllablesPerSec = syllableWeight / effectiveSpeakSec;
    const requiredWordsPerSec = wordCount / effectiveSpeakSec;
    const wpsLabel = Math.max(1.2, Math.min(4.2, requiredWordsPerSec)).toFixed(1);
    const finishTargetSec = Math.max(1.5, segmentSec - (isFinalSegment ? 0.45 : 0.20)).toFixed(1);

    let tempoBand: SpeechPacingProfile['tempoBand'];
    let pacingInstruction: string;

    if (requiredSyllablesPerSec >= 4.9) {
      tempoBand = 'very_fast';
      pacingInstruction = `ADAPTIVE TEMPO — BRISK & CONTINUOUS (~${wpsLabel} words/sec): This segment is text-dense. Begin speaking IMMEDIATELY at 0.15s with ZERO pauses between clauses or sentences. Maintain a crisp, fluent, brisk speaking pace without slowing down so EVERY SINGLE WORD completes cleanly by ${finishTargetSec}s — NEVER get cut off at the end.`;
    } else if (requiredSyllablesPerSec >= 4.0) {
      tempoBand = 'brisk';
      pacingInstruction = `ADAPTIVE TEMPO — CONFIDENT & SLIGHTLY BRISK (~${wpsLabel} words/sec): Begin speaking promptly at 0.2s and keep continuous, steady forward momentum with only tiny natural breaths (<0.2s) at sentence breaks. NO long pauses. Finish the very last word cleanly by ${finishTargetSec}s.`;
    } else if (requiredSyllablesPerSec >= 2.8) {
      tempoBand = 'balanced';
      pacingInstruction = `ADAPTIVE TEMPO — SMOOTH & EVEN (~${wpsLabel} words/sec): Begin speaking promptly at 0.25s and deliver all words in one smooth, rhythmic, uninterrupted flow — ZERO random pauses, ZERO mid-sentence hesitations, ZERO trailing off. Complete the final word cleanly around ${finishTargetSec}s.`;
    } else {
      tempoBand = 'measured';
      pacingInstruction = `ADAPTIVE TEMPO — MEASURED & EVENLY SPACED (~${wpsLabel} words/sec): Speak warmly, slowly, and clearly with deliberate resonant enunciation so these exact words naturally fill the ${segmentSec}s clip from 0.3s to ${finishTargetSec}s — achieve this through unhurried, clear articulation rather than inserting awkward silent gaps or repeating words.`;
    }

    return {
      wordCount,
      syllableWeight,
      requiredSyllablesPerSec,
      requiredWordsPerSec,
      tempoBand,
      pacingInstruction,
    };
  }

  function splitDialogueAcrossSegments(fullDialogue: string, segmentPlan: number[]): string[] {
    const clean = fullDialogue.replace(/\s+/g, ' ').trim();
    const k = Math.max(1, segmentPlan.length);
    if (!clean || k === 1) return [clean];

    // Weight final segment capacity at 93% so the ending ALWAYS finishes with clean breathing room and never cuts off
    const effectiveCapacities = segmentPlan.map((s, idx) =>
      idx === k - 1 ? Math.max(2.5, s * 0.93) : s
    );
    const totalCapacity = effectiveCapacities.reduce((a, b) => a + b, 0) || k;
    const targetFractions = effectiveCapacities.map((c) => c / totalCapacity);

    // 1. Prefer clean sentence boundaries first
    let units = clean
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);

    // 2. If fewer units than segments, or one giant sentence dominates by syllable weight, split long units at clause punctuation
    const totalWeight = estimateSpeechWeight(clean);
    const maxUnitWeight = Math.max(...units.map(estimateSpeechWeight), 0);
    if (units.length < k || maxUnitWeight > totalWeight * (k === 3 ? 0.48 : 0.64)) {
      const expanded: string[] = [];
      for (const u of units) {
        if (estimateSpeechWeight(u) > Math.max(16, totalWeight / k)) {
          const clauses = u
            .split(/(?<=[,;:])\s+/)
            .map((c) => c.trim())
            .filter(Boolean);
          expanded.push(...clauses);
        } else {
          expanded.push(u);
        }
      }
      units = expanded;
    }

    // 3. Fallback to syllable-weighted word splits if still fewer than k chunks
    if (units.length < k) {
      const allWords = clean.split(/\s+/).filter(Boolean);
      const wordWeights = allWords.map(estimateSpeechWeight);
      const sumW = wordWeights.reduce((a, b) => a + b, 0) || 1;
      const result: string[] = [];
      let cursor = 0;
      for (let i = 0; i < k; i += 1) {
        if (i === k - 1) {
          result.push(allWords.slice(cursor).join(' '));
          break;
        }
        const targetW = sumW * targetFractions[i];
        let acc = 0;
        let end = cursor;
        while (end < allWords.length - (k - 1 - i) && (end === cursor || acc < targetW)) {
          acc += wordWeights[end];
          end += 1;
        }
        result.push(allWords.slice(cursor, end).join(' '));
        cursor = end;
      }
      return result;
    }

    const unitWeights = units.map(estimateSpeechWeight);
    const n = units.length;
    const sumUnitWeight = unitWeights.reduce((a, b) => a + b, 0) || 1;

    // Globally optimal contiguous syllable-weighted partition for k=2 or k=3
    if (k === 2) {
      let bestSplit = 1;
      let bestCost = Number.POSITIVE_INFINITY;
      let leftW = 0;
      for (let s1 = 1; s1 < n; s1 += 1) {
        leftW += unitWeights[s1 - 1];
        const rightW = sumUnitWeight - leftW;
        // Slightly penalize overloading the final segment more than the earlier segment
        const rightOverflow = Math.max(0, rightW / sumUnitWeight - targetFractions[1]);
        const cost =
          Math.pow(leftW / sumUnitWeight - targetFractions[0], 2) +
          Math.pow(rightW / sumUnitWeight - targetFractions[1], 2) +
          rightOverflow * rightOverflow * 1.5;
        if (cost < bestCost) {
          bestCost = cost;
          bestSplit = s1;
        }
      }
      return [units.slice(0, bestSplit).join(' '), units.slice(bestSplit).join(' ')];
    }

    if (k === 3) {
      let bestS1 = 1;
      let bestS2 = 2;
      let bestCost = Number.POSITIVE_INFINITY;
      const prefix: number[] = [0];
      for (let i = 0; i < n; i += 1) prefix.push(prefix[i] + unitWeights[i]);
      for (let s1 = 1; s1 < n - 1; s1 += 1) {
        for (let s2 = s1 + 1; s2 < n; s2 += 1) {
          const w0 = prefix[s1];
          const w1 = prefix[s2] - prefix[s1];
          const w2 = sumUnitWeight - prefix[s2];
          const lastOverflow = Math.max(0, w2 / sumUnitWeight - targetFractions[2]);
          const cost =
            Math.pow(w0 / sumUnitWeight - targetFractions[0], 2) +
            Math.pow(w1 / sumUnitWeight - targetFractions[1], 2) +
            Math.pow(w2 / sumUnitWeight - targetFractions[2], 2) +
            lastOverflow * lastOverflow * 1.5;
          if (cost < bestCost) {
            bestCost = cost;
            bestS1 = s1;
            bestS2 = s2;
          }
        }
      }
      return [
        units.slice(0, bestS1).join(' '),
        units.slice(bestS1, bestS2).join(' '),
        units.slice(bestS2).join(' '),
      ];
    }

    // Generic fallback for k > 3
    const out: string[] = [];
    let idx = 0;
    for (let i = 0; i < k; i += 1) {
      const targetW = sumUnitWeight * targetFractions[i];
      let acc = 0;
      const startIdx = idx;
      while (idx < n - (k - 1 - i) && (idx === startIdx || acc + unitWeights[idx] <= targetW * 1.12)) {
        acc += unitWeights[idx];
        idx += 1;
      }
      if (i === k - 1) idx = n;
      out.push(units.slice(startIdx, idx).join(' '));
    }
    return out;
  }

  function buildSegmentScopedScenePrompt(
    scenePrompt: string,
    dialogue: ExtractedSpokenDialogue,
    segmentLine: string
  ): string {
    if (!dialogue.spans.length) return scenePrompt;
    // Replace the first quote span with ONLY this segment's exact assigned line,
    // and remove any subsequent quote spans so the model never sees lines from other segments.
    const first = dialogue.spans[0];
    let rebuilt = scenePrompt.slice(0, first.start) + `"${segmentLine}"`;
    let cursor = first.end;
    for (let i = 1; i < dialogue.spans.length; i += 1) {
      const sp = dialogue.spans[i];
      rebuilt += scenePrompt.slice(cursor, sp.start);
      cursor = sp.end;
    }
    rebuilt += scenePrompt.slice(cursor);
    return rebuilt.replace(/\s{2,}/g, ' ').trim();
  }

  function buildVerbatimSpeechDirective(
    segmentLine: string,
    opts: {
      segmentSec: number;
      partIndex: number;
      totalParts: number;
      alreadySpokenTail?: string;
      correctiveRetryNote?: string;
    }
  ): string {
    const isFinalSegment = opts.partIndex >= opts.totalParts - 1;
    const pacing = computeSpeechPacingProfile(segmentLine, opts.segmentSec, isFinalSegment);
    const words = segmentLine.trim().split(/\s+/).filter(Boolean);
    const endingAnchor = words.slice(-Math.min(5, words.length)).join(' ');
    const partTag =
      opts.totalParts > 1 ? ` · PART ${opts.partIndex + 1} OF ${opts.totalParts}` : '';
    const alreadyBlock = opts.alreadySpokenTail
      ? `\n- ALREADY SPOKEN IN PREVIOUS PART (STRICTLY DO NOT REPEAT ANY WORD OF THIS): "...${opts.alreadySpokenTail}"`
      : '';
    const retryBlock = opts.correctiveRetryNote
      ? `\n- MANDATORY FIX FROM PRIOR TAKE: ${opts.correctiveRetryNote}`
      : '';
    const finishLock = isFinalSegment
      ? `\n- COMPLETE ENDING LOCK: You MUST clearly finish speaking the final words "${endingAnchor}" at least 0.4s before second ${opts.segmentSec}s so the clip NEVER cuts off mid-word or mid-sentence.`
      : `\n- CONTINUOUS TRANSITION LOCK: Finish speaking "${endingAnchor}" smoothly by ${(opts.segmentSec - 0.2).toFixed(1)}s with ZERO dead silence at the end so Part ${opts.partIndex + 2} continues seamlessly.`;
    return `MANDATORY VERBATIM SPOKEN DIALOGUE & ADAPTIVE PACING (${opts.segmentSec}s SEGMENT${partTag} — 100% WORD-FOR-WORD):
- SPEAK THESE EXACT WORDS ALOUD ONCE IN EXACT ORDER:
"${segmentLine}"${alreadyBlock}
- ${pacing.pacingInstruction}
- ZERO RANDOM PAUSES RULE: Never stop talking randomly mid-sentence, never insert long silent gaps (>0.35s) between sentences, and never freeze silently before finishing the line.${finishLock}
- NON-NEGOTIABLE WORD ACCURACY: Speak EVERY SINGLE WORD above verbatim exactly as written. ZERO skipped words, ZERO added or substituted words, ZERO paraphrasing, ZERO repeating any word or sentence. Pronounce every name and Sanskrit term clearly with crisp lip-sync.${retryBlock}`;
  }

  function normalizeSpokenWordToken(raw: string): string {
    return raw
      .toLowerCase()
      .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
      .replace(/['’]/g, '');
  }

  function spokenWordsRoughlyEqual(a: string, b: string): boolean {
    if (a === b) return true;
    // Allow trivial Sanskrit transliteration spelling differences (e.g. sri/shri, bhashyam/bhashya)
    if ((a === 'sri' && b === 'shri') || (a === 'shri' && b === 'sri')) return true;
    const minLen = Math.min(a.length, b.length);
    const maxLen = Math.max(a.length, b.length);
    if (minLen < 5 || maxLen - minLen > 2) return false;
    // Fast bounded Levenshtein distance <= 2 for long proper nouns / Sanskrit terms
    const prev = new Array<number>(b.length + 1);
    const curr = new Array<number>(b.length + 1);
    for (let j = 0; j <= b.length; j += 1) prev[j] = j;
    for (let i = 1; i <= a.length; i += 1) {
      curr[0] = i;
      for (let j = 1; j <= b.length; j += 1) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      }
      for (let j = 0; j <= b.length; j += 1) prev[j] = curr[j];
    }
    const maxAllowedDist = minLen >= 9 ? 2 : 1;
    return prev[b.length] <= maxAllowedDist;
  }

  interface SegmentAudioPacing {
    durationSec: number;
    hasAudio: boolean;
    leadingSilenceSec: number;
    trailingSilenceSec: number;
    maxInternalPauseSec: number;
    speechEndsAbruptly: boolean;
  }

  async function analyzeSegmentAudioPacing(videoPath: string): Promise<SegmentAudioPacing> {
    const fallback: SegmentAudioPacing = {
      durationSec: 0,
      hasAudio: false,
      leadingSilenceSec: 0,
      trailingSilenceSec: 0,
      maxInternalPauseSec: 0,
      speechEndsAbruptly: false,
    };
    try {
      const mediaInfo = await probeMediaViaFfmpeg(videoPath);
      const durationSec = mediaInfo.durationSec || 0;
      if (!mediaInfo.hasAudio || durationSec <= 0.5) {
        return { ...fallback, durationSec, hasAudio: mediaInfo.hasAudio };
      }

      const { stderr } = await execFileAsync(
        FFMPEG_BIN,
        ['-hide_banner', '-i', videoPath, '-af', 'silencedetect=noise=-32dB:d=0.40', '-f', 'null', '-'],
        { timeout: 20000 }
      );
      const log = String(stderr || '');
      const silences: Array<{ start: number; end: number; duration: number }> = [];
      let pendingStart: number | null = null;
      const lineRegex = /silence_(start|end):\s*([0-9.]+)(?:.*silence_duration:\s*([0-9.]+))?/g;
      let m: RegExpExecArray | null;
      while ((m = lineRegex.exec(log)) !== null) {
        const kind = m[1];
        const val = Number.parseFloat(m[2]);
        if (!Number.isFinite(val)) continue;
        if (kind === 'start') {
          pendingStart = val;
        } else if (kind === 'end') {
          const start = pendingStart !== null ? pendingStart : Math.max(0, val - (Number.parseFloat(m[3] || '0') || 0));
          const dur = Number.parseFloat(m[3] || '') || Math.max(0, val - start);
          silences.push({ start, end: val, duration: dur });
          pendingStart = null;
        }
      }
      if (pendingStart !== null && pendingStart < durationSec) {
        silences.push({
          start: pendingStart,
          end: durationSec,
          duration: Math.max(0, durationSec - pendingStart),
        });
      }

      let leadingSilenceSec = 0;
      let trailingSilenceSec = 0;
      let maxInternalPauseSec = 0;

      for (const s of silences) {
        if (s.start <= 0.15) {
          leadingSilenceSec = Math.max(leadingSilenceSec, s.end);
        } else if (s.end >= durationSec - 0.15) {
          trailingSilenceSec = Math.max(trailingSilenceSec, durationSec - s.start);
        } else {
          maxInternalPauseSec = Math.max(maxInternalPauseSec, s.duration);
        }
      }

      // Guard against an all-silent segment being misclassified
      if (leadingSilenceSec >= durationSec - 0.25) {
        trailingSilenceSec = 0;
      }

      return {
        durationSec,
        hasAudio: true,
        leadingSilenceSec,
        trailingSilenceSec,
        maxInternalPauseSec,
        speechEndsAbruptly: trailingSilenceSec < 0.08 && leadingSilenceSec < durationSec - 0.5,
      };
    } catch {
      return fallback;
    }
  }

  // Gently trim excessive dead leading (>0.65s) or dead trailing (>1.15s) silence on finished spoken clips
  // without ever touching a single syllable of speech.
  async function trimExcessiveEdgeSilence(videoPath: string): Promise<void> {
    try {
      const pacing = await analyzeSegmentAudioPacing(videoPath);
      if (!pacing.hasAudio || pacing.durationSec < 3.0) return;
      // Skip if entire clip looks silent
      if (pacing.leadingSilenceSec >= pacing.durationSec - 0.8) return;

      const trimStart = pacing.leadingSilenceSec > 0.65 ? Math.max(0, pacing.leadingSilenceSec - 0.20) : 0;
      const trimEnd =
        pacing.trailingSilenceSec > 1.15
          ? Math.max(trimStart + 1.5, pacing.durationSec - (pacing.trailingSilenceSec - 0.45))
          : pacing.durationSec;

      if (trimStart <= 0.08 && trimEnd >= pacing.durationSec - 0.15) return;
      if (trimEnd - trimStart < 2.0) return;

      const tmpPath = `${videoPath}.edgetrim_${Date.now()}.mp4`;
      try {
        await execFileAsync(
          FFMPEG_BIN,
          [
            '-y',
            '-i',
            videoPath,
            '-ss',
            trimStart.toFixed(3),
            '-to',
            trimEnd.toFixed(3),
            '-c:v',
            'libx264',
            '-preset',
            'fast',
            '-crf',
            '18',
            '-pix_fmt',
            'yuv420p',
            '-c:a',
            'aac',
            '-b:a',
            '192k',
            '-ar',
            '48000',
            '-ac',
            '2',
            '-movflags',
            '+faststart',
            tmpPath,
          ],
          { timeout: 90000 }
        );
        if (fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 20000) {
          fs.renameSync(tmpPath, videoPath);
        }
      } finally {
        if (fs.existsSync(tmpPath)) {
          try {
            fs.unlinkSync(tmpPath);
          } catch {
            // ignore cleanup failure
          }
        }
      }
    } catch {
      // Non-fatal: keep original file intact
    }
  }

  interface SpokenVerificationResult {
    transcript: string;
    orderedCoverage: number;
    extraWordRatio: number;
    hasRepetition: boolean;
    isCutOffAtEnd: boolean;
    hasAwkwardPause: boolean;
    missingFinalWordsCount: number;
    needsRetry: boolean;
    score: number;
    unspokenTrailingWords: string;
    reason: string;
  }

  function evaluateSpokenVerbatimMatch(
    expectedText: string,
    transcribedText: string,
    opts?: {
      audioPacing?: SegmentAudioPacing | null;
      isFinalSegment?: boolean;
    }
  ): SpokenVerificationResult {
    const isFinalSegment = opts?.isFinalSegment ?? true;
    const audioPacing = opts?.audioPacing || null;
    const rawExpectedWords = expectedText.trim().split(/\s+/).filter(Boolean);
    const expTokens = rawExpectedWords.map(normalizeSpokenWordToken).filter(Boolean);
    const transTokens = transcribedText
      .trim()
      .split(/\s+/)
      .map(normalizeSpokenWordToken)
      .filter(Boolean);

    if (expTokens.length === 0) {
      return {
        transcript: transcribedText,
        orderedCoverage: 1,
        extraWordRatio: 0,
        hasRepetition: false,
        isCutOffAtEnd: false,
        hasAwkwardPause: false,
        missingFinalWordsCount: 0,
        needsRetry: false,
        score: 1,
        unspokenTrailingWords: '',
        reason: '',
      };
    }

    if (transTokens.length === 0) {
      return {
        transcript: '',
        orderedCoverage: 0,
        extraWordRatio: 0,
        hasRepetition: false,
        isCutOffAtEnd: true,
        hasAwkwardPause: true,
        missingFinalWordsCount: expTokens.length,
        needsRetry: true,
        score: 0,
        unspokenTrailingWords: expectedText.trim(),
        reason: 'No audible spoken words detected; begin speaking immediately at 0.2s and speak every exact word clearly aloud.',
      };
    }

    // 1. Longest Common Subsequence (ordered verbatim match) + highest matched expected index
    const m = expTokens.length;
    const n = transTokens.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = 1; i <= m; i += 1) {
      for (let j = 1; j <= n; j += 1) {
        if (spokenWordsRoughlyEqual(expTokens[i - 1], transTokens[j - 1])) {
          dp[i][j] = dp[i - 1][j - 1] + 1;
        } else {
          dp[i][j] = dp[i - 1][j] >= dp[i][j - 1] ? dp[i - 1][j] : dp[i][j - 1];
        }
      }
    }
    const matchedCount = dp[m][n];
    const orderedCoverage = matchedCount / m;
    const extraWordRatio = Math.max(0, n - matchedCount) / m;

    // Backtrack to find the last expected word actually spoken in order
    let lastMatchedExpIdx = -1;
    let bi = m;
    let bj = n;
    while (bi > 0 && bj > 0) {
      if (spokenWordsRoughlyEqual(expTokens[bi - 1], transTokens[bj - 1])) {
        if (lastMatchedExpIdx === -1) lastMatchedExpIdx = bi - 1;
        bi -= 1;
        bj -= 1;
      } else if (dp[bi - 1][bj] >= dp[bi][bj - 1]) {
        bi -= 1;
      } else {
        bj -= 1;
      }
    }

    // 2. Detect unintentional 4-word repeated phrases not present twice in expectedText
    const expected4Grams = new Map<string, number>();
    for (let i = 0; i + 4 <= expTokens.length; i += 1) {
      const g = expTokens.slice(i, i + 4).join(' ');
      expected4Grams.set(g, (expected4Grams.get(g) || 0) + 1);
    }
    const trans4Grams = new Map<string, number>();
    let hasRepeatedPhrase = false;
    for (let i = 0; i + 4 <= transTokens.length; i += 1) {
      const g = transTokens.slice(i, i + 4).join(' ');
      const nextCount = (trans4Grams.get(g) || 0) + 1;
      trans4Grams.set(g, nextCount);
      if (nextCount > (expected4Grams.get(g) || 0) && nextCount >= 2) {
        hasRepeatedPhrase = true;
        break;
      }
    }
    const hasRepetition = hasRepeatedPhrase || transTokens.length > expTokens.length * 1.3 + 4;

    // 3. Detect ANY end-of-segment cutoff (even 1–2 final words chopped off!)
    const missingFinalWordsCount = lastMatchedExpIdx >= 0 ? Math.max(0, m - 1 - lastMatchedExpIdx) : m;
    let unspokenTrailingWords = '';
    if (!hasRepetition && missingFinalWordsCount >= 1 && lastMatchedExpIdx >= Math.floor(m * 0.35)) {
      let normIdx = 0;
      let rawCutIdx = rawExpectedWords.length;
      for (let r = 0; r < rawExpectedWords.length; r += 1) {
        if (normalizeSpokenWordToken(rawExpectedWords[r])) {
          if (normIdx === lastMatchedExpIdx + 1) {
            rawCutIdx = r;
            break;
          }
          normIdx += 1;
        }
      }
      if (rawCutIdx < rawExpectedWords.length) {
        unspokenTrailingWords = rawExpectedWords.slice(rawCutIdx).join(' ').trim();
      }
    }

    const isCutOffAtEnd =
      missingFinalWordsCount >= 1 ||
      Boolean(audioPacing?.speechEndsAbruptly && orderedCoverage < 0.96);

    const hasAwkwardPause = Boolean(
      audioPacing &&
        audioPacing.hasAudio &&
        (audioPacing.maxInternalPauseSec >= 1.10 || audioPacing.leadingSilenceSec >= 1.65)
    );

    const score =
      orderedCoverage -
      extraWordRatio * 0.45 -
      (hasRepetition ? 0.45 : 0) -
      (isCutOffAtEnd ? 0.30 + Math.min(0.25, missingFinalWordsCount * 0.04) : 0) -
      (hasAwkwardPause ? 0.25 : 0);

    const minCoverage = isFinalSegment ? 0.88 : 0.80;
    const needsRetry =
      hasRepetition ||
      orderedCoverage < minCoverage ||
      extraWordRatio > 0.25 ||
      (isFinalSegment && isCutOffAtEnd) ||
      hasAwkwardPause;

    const reasons: string[] = [];
    if (isCutOffAtEnd) {
      const endingHint = unspokenTrailingWords || rawExpectedWords.slice(-Math.min(5, rawExpectedWords.length)).join(' ');
      reasons.push(
        `The previous take CUT OFF at the end before finishing "${endingHint}". SPEAK 18–25% FASTER starting immediately at 0.15s with ZERO pauses so EVERY word — especially "${endingHint}" — finishes cleanly at least 0.4s before the end.`
      );
    }
    if (hasAwkwardPause && audioPacing) {
      if (audioPacing.maxInternalPauseSec >= 1.10) {
        reasons.push(
          `The previous take had a random ${audioPacing.maxInternalPauseSec.toFixed(1)}s silent pause mid-speech. Speak continuously from start to finish with ZERO random pauses or hesitations.`
        );
      }
      if (audioPacing.leadingSilenceSec >= 1.65) {
        reasons.push(
          `The previous take waited ${audioPacing.leadingSilenceSec.toFixed(1)}s before starting to speak. Begin speaking IMMEDIATELY at 0.2s.`
        );
      }
    }
    if (hasRepetition) {
      reasons.push('The speaker repeated a phrase — NEVER repeat any word or sentence.');
    }
    if (orderedCoverage < minCoverage && !isCutOffAtEnd) {
      reasons.push('Some exact words were skipped or altered — speak EVERY single word verbatim.');
    }
    if (extraWordRatio > 0.25) {
      reasons.push('Extra unscripted words were spoken — speak ONLY the exact quoted text.');
    }

    return {
      transcript: transcribedText,
      orderedCoverage,
      extraWordRatio,
      hasRepetition,
      isCutOffAtEnd,
      hasAwkwardPause,
      missingFinalWordsCount,
      needsRetry,
      score,
      unspokenTrailingWords,
      reason: reasons.join(' '),
    };
  }

  async function transcribeVideoSegmentAudio(videoPath: string): Promise<string> {
    const tempAudioPath = `${videoPath}.speech_${Date.now()}.mp3`;
    try {
      const mediaInfo = await probeMediaViaFfmpeg(videoPath);
      if (!mediaInfo.hasAudio) return '';

      await execFileAsync(
        FFMPEG_BIN,
        ['-y', '-i', videoPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', tempAudioPath],
        { timeout: 25000 }
      );
      if (!fs.existsSync(tempAudioPath)) return '';
      const audioBase64 = fs.readFileSync(tempAudioPath).toString('base64');
      if (!audioBase64) return '';

      const audioAi = getAudioTranscriptionClient();
      const transcribeResp = (await audioAi.interactions.create(
        {
          model: 'gemini-3.5-transcribe',
          store: false,
          input: [
            {
              type: 'audio',
              data: audioBase64,
              mime_type: 'audio/mp3',
            },
            {
              type: 'text',
              text: 'Transcribe every spoken word verbatim in exact order, including any repeated words or phrases. Output only the spoken transcript.',
            },
          ],
        },
        { timeout: 30000 }
      )) as unknown as InteractionVideoPayload;

      if (typeof transcribeResp?.output_text === 'string' && transcribeResp.output_text.trim()) {
        return transcribeResp.output_text.trim();
      }
      if (Array.isArray(transcribeResp?.outputs)) {
        const joined = transcribeResp.outputs
          .filter((o) => o && o.type === 'text' && typeof o.text === 'string')
          .map((o) => o.text || '')
          .join(' ')
          .trim();
        if (joined) return joined;
      }
      return '';
    } catch (err) {
      console.warn(
        'Non-fatal speech verification transcription skip:',
        err instanceof Error ? err.message : err
      );
      return '';
    } finally {
      if (fs.existsSync(tempAudioPath)) {
        try {
          fs.unlinkSync(tempAudioPath);
        } catch {
          // ignore cleanup failure
        }
      }
    }
  }

  // Exact segment partitioner for continuous single-take clips (3s–30s).
  // Gemini Omni Flash supports 3s–15s on Turn 1 and 3s–10s per extension turn via previous_interaction_id (up to 30s total).
  function planContinuousClipSegments(totalSec: number): number[] {
    const clamped = Math.max(3, Math.min(30, Math.round(totalSec)));
    if (clamped <= 15) return [clamped];
    if (clamped <= 20) return [10, clamped - 10];
    if (clamped <= 25) return [clamped - 10, 10];
    const ext2 = Math.floor((clamped - 10) / 2);
    const ext1 = clamped - 10 - ext2;
    return [10, ext1, ext2];
  }

  async function concatTwoContinuousVideoFiles(
    firstPath: string,
    secondPath: string,
    outputPath: string,
    opts?: { trimJoinSilence?: boolean }
  ): Promise<void> {
    const [metaA, metaB, pacingA, pacingB] = await Promise.all([
      probeMediaViaFfmpeg(firstPath),
      probeMediaViaFfmpeg(secondPath),
      opts?.trimJoinSilence ? analyzeSegmentAudioPacing(firstPath) : Promise.resolve(null),
      opts?.trimJoinSilence ? analyzeSegmentAudioPacing(secondPath) : Promise.resolve(null),
    ]);
    const targetW = metaA.width > 0 ? metaA.width : metaB.width > 0 ? metaB.width : 1280;
    const targetH = metaA.height > 0 ? metaA.height : metaB.height > 0 ? metaB.height : 720;
    const evenW = targetW % 2 === 0 ? targetW : targetW + 1;
    const evenH = targetH % 2 === 0 ? targetH : targetH + 1;
    const includeAudio = metaA.hasAudio || metaB.hasAudio;

    // Trim excessive dead silence at the join boundary so consecutive segments never create a multi-second pause!
    const trimEndA =
      pacingA &&
      pacingA.hasAudio &&
      pacingA.durationSec > 1.5 &&
      pacingA.trailingSilenceSec > 0.32 &&
      pacingA.leadingSilenceSec < pacingA.durationSec - 0.8
        ? Math.max(1.0, pacingA.durationSec - (pacingA.trailingSilenceSec - 0.16))
        : null;
    const trimStartB =
      pacingB &&
      pacingB.hasAudio &&
      pacingB.durationSec > 1.5 &&
      pacingB.leadingSilenceSec > 0.28 &&
      pacingB.leadingSilenceSec < pacingB.durationSec - 0.8
        ? Math.max(0, pacingB.leadingSilenceSec - 0.12)
        : null;

    const v0Trim = trimEndA !== null ? `trim=end=${trimEndA.toFixed(3)},setpts=PTS-STARTPTS,` : '';
    const v1Trim = trimStartB !== null ? `trim=start=${trimStartB.toFixed(3)},setpts=PTS-STARTPTS,` : '';
    const a0Trim = trimEndA !== null ? `atrim=end=${trimEndA.toFixed(3)},asetpts=PTS-STARTPTS,` : 'asetpts=PTS-STARTPTS,';
    const a1Trim = trimStartB !== null ? `atrim=start=${trimStartB.toFixed(3)},asetpts=PTS-STARTPTS,` : 'asetpts=PTS-STARTPTS,';

    const v0 = `[0:v]${v0Trim}fps=24,scale=${evenW}:${evenH}:force_original_aspect_ratio=decrease,pad=${evenW}:${evenH}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v0]`;
    const v1 = `[1:v]${v1Trim}fps=24,scale=${evenW}:${evenH}:force_original_aspect_ratio=decrease,pad=${evenW}:${evenH}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v1]`;

    const ffArgs: string[] = ['-y', '-i', firstPath, '-i', secondPath];
    let filterComplex = '';
    const mapArgs: string[] = [];

    if (includeAudio) {
      const a0 = metaA.hasAudio
        ? `[0:a]${a0Trim}aresample=48000,aformat=channel_layouts=stereo[a0]`
        : `anullsrc=r=48000:cl=stereo:d=${Math.max(0.5, trimEndA ?? metaA.durationSec ?? 5)}[a0]`;
      const a1 = metaB.hasAudio
        ? `[1:a]${a1Trim}aresample=48000,aformat=channel_layouts=stereo[a1]`
        : `anullsrc=r=48000:cl=stereo:d=${Math.max(0.5, metaB.durationSec || 5)}[a1]`;
      filterComplex = `${v0};${v1};${a0};${a1};[v0][a0][v1][a1]concat=n=2:v=1:a=1[vout][aout]`;
      mapArgs.push('-map', '[vout]', '-map', '[aout]', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2');
    } else {
      filterComplex = `${v0};${v1};[v0][v1]concat=n=2:v=1:a=0[vout]`;
      mapArgs.push('-map', '[vout]', '-an');
    }

    ffArgs.push(
      '-filter_complex',
      filterComplex,
      ...mapArgs,
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      outputPath
    );

    await execFileAsync(FFMPEG_BIN, ffArgs, { timeout: 180000 });
  }

  interface SingleClipSpeechMeta {
    expectedLine: string;
    requestedSec: number;
    aspectRatio: '16:9' | '9:16';
    resolution: SupportedVideoResolution;
    duration: string;
    imageParts: Array<{ type: 'image'; mime_type: string; data: string }>;
    buildPrompt: (correctiveRetryNote?: string) => string;
    plainWhiteBg: boolean;
    startedAt: number;
  }
  const singleClipSpeechVerifyRegistry = new Map<string, SingleClipSpeechMeta>();

  interface ContinuousSegmentAttempt {
    path: string;
    interactionId: string;
    score: number;
    evalResult: SpokenVerificationResult;
  }

  interface ContinuousClipJob {
    rootInteractionId: string;
    activeInteractionId: string;
    lastCompletedInteractionId: string;
    prevSegmentCompletedInteractionId: string;
    fileKey: string;
    aspectRatio: '16:9' | '9:16';
    resolution: SupportedVideoResolution;
    plainWhiteBg: boolean;
    segmentPlan: number[];
    currentSegmentIndex: number;
    totalTargetSec: number;
    accumulatedDurationSec: number;
    latestCombinedPath?: string;
    tempPaths: string[];
    title: string;
    scenePrompt: string;
    spokenDialogue: ExtractedSpokenDialogue | null;
    dialoguePlan: string[];
    lastSpokenTail: string;
    segmentRetryCounts: Record<number, number>;
    bestSegmentAttempt: Record<number, ContinuousSegmentAttempt>;
    usedTailCompletionExtension: boolean;
    turn1ImageParts: Array<{ type: 'image'; mime_type: string; data: string }>;
    turn1CompiledPromptBuilder: (correctiveRetryNote?: string) => string;
    bindingsText: string;
    exactAllowedCastNames: string;
    characterRefParts: Array<{ type: 'image'; mime_type: string; data: string }>;
    presetGuide: string;
    mandatoryStyleDirective: string;
    status: 'in_progress' | 'completed' | 'failed';
    isAdvancing: boolean;
    phaseText: string;
    videoUrl?: string;
    durationSec?: number;
    error?: string;
    startedAt: number;
    advancePromise?: Promise<void>;
  }
  const continuousClipRegistry = new Map<string, ContinuousClipJob>();

  function buildContinuousPartPrompt(
    job: ContinuousClipJob,
    partIdx: number,
    correctiveRetryNote?: string
  ): string {
    const totalParts = job.segmentPlan.length;
    const partSec = Math.max(3, Math.min(10, job.segmentPlan[partIdx] || 8));
    const startSec = job.segmentPlan.slice(0, partIdx).reduce((acc, s) => acc + s, 0);
    const endSec = startSec + partSec;
    const isFinalExtension = partIdx === totalParts - 1;
    const partSpokenLine = (job.dialoguePlan[partIdx] || '').trim();
    const scopedScenePrompt =
      job.spokenDialogue && partSpokenLine
        ? buildSegmentScopedScenePrompt(job.scenePrompt, job.spokenDialogue, partSpokenLine)
        : job.scenePrompt;

    const speechDirective = partSpokenLine
      ? `${buildVerbatimSpeechDirective(partSpokenLine, {
          segmentSec: partSec,
          partIndex: partIdx,
          totalParts,
          alreadySpokenTail: job.lastSpokenTail,
          correctiveRetryNote,
        })}\n\n`
      : '';

    const castContinuationLock =
      job.exactAllowedCastNames.trim().length > 0
        ? `LOCKED CHARACTER CATALOG CAST (${job.exactAllowedCastNames}): Keep every character 100% identical to their attached reference image(s) and preceding seconds — exact same face, clothing, tilak, hair, and handheld objects. Do NOT add any extra character.\n${job.bindingsText}`
        : `NO-CAST LOCK: Keep the exact same character-free composition from the preceding seconds. Do NOT introduce any unrequested people.`;

    const whiteBgLock = job.plainWhiteBg
      ? `\nHOLOBOX PURE WHITE LOCK: Keep the background 100% pure even #FFFFFF, stationary locked camera, fixed floor line, and full head-to-feet framing with >=10% white margins.`
      : '';

    return `${speechDirective}SEAMLESS CONTINUOUS SINGLE-TAKE EXTENSION (Part ${partIdx + 1} of ${totalParts} · seconds ${startSec}s–${endSec}s of ${job.totalTargetSec}s):
Continue seamlessly from the exact final frame of the preceding segment with ZERO jump cuts, ZERO scene resets, and uninterrupted camera, lighting, and voice flow.
${
  isFinalExtension
    ? `Complete this final segment smoothly by second ${job.totalTargetSec}s.`
    : `Deliver this segment naturally and end smoothly ready for Part ${partIdx + 2} without cutting or fading out.`
}

EXACT SCENE TEXT FOR THIS SEGMENT ("${job.title}"):
${scopedScenePrompt}

${castContinuationLock}${whiteBgLock}`;
  }

  function cleanupContinuousClipTempFiles(job: ContinuousClipJob): void {
    for (const tempPath of job.tempPaths) {
      if (tempPath && fs.existsSync(tempPath)) {
        try {
          fs.unlinkSync(tempPath);
        } catch {
          // ignore cleanup failure
        }
      }
    }
    job.tempPaths = [];
    job.latestCombinedPath = undefined;
  }

  async function advanceContinuousClipJob(
    job: ContinuousClipJob,
    completedInteraction: InteractionVideoPayload,
    outputFilePath: string
  ): Promise<void> {
    job.isAdvancing = true;
    const runPromise = (async () => {
      try {
        if (job.status === 'failed') return;

        const segIdx = job.currentSegmentIndex;
        const segTargetSec = job.segmentPlan[segIdx] || 8;
        const totalParts = job.segmentPlan.length;
        const stamp = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
        let chosenSegPath = path.resolve(
          GENERATED_VIDEOS_DIR,
          `${job.fileKey}_cont_seg${segIdx}_${stamp}.mp4`
        );
        if (!chosenSegPath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
          throw new Error('Invalid temporary segment path for continuous clip.');
        }

        job.phaseText = `Processing continuous ${job.totalTargetSec}s clip · Part ${segIdx + 1} of ${totalParts}...`;
        await saveInteractionVideoToFile(completedInteraction, chosenSegPath);
        job.tempPaths.push(chosenSegPath);
        let chosenInteractionId = completedInteraction.id || job.activeInteractionId;

        // Verbatim Spoken-Word, Pause, & End-Cutoff Verification with Surgical Retries per Segment
        const expectedLine = (job.dialoguePlan[segIdx] || '').trim();
        const isFinalPart = segIdx === totalParts - 1;
        let chosenEval: SpokenVerificationResult | null = null;
        if (expectedLine) {
          job.phaseText = `Verifying exact pacing & spoken words · Part ${segIdx + 1} of ${totalParts}...`;
          const [transcript, audioPacing] = await Promise.all([
            transcribeVideoSegmentAudio(chosenSegPath),
            analyzeSegmentAudioPacing(chosenSegPath),
          ]);
          if (transcript) {
            const evalResult = evaluateSpokenVerbatimMatch(expectedLine, transcript, {
              audioPacing,
              isFinalSegment: isFinalPart,
            });
            const priorRetryCount = job.segmentRetryCounts[segIdx] || 0;
            const maxRetriesForSeg = isFinalPart ? 2 : 1;
            const prevBest = job.bestSegmentAttempt[segIdx];

            // Keep track of best scoring attempt across retries
            if (!prevBest || evalResult.score > prevBest.score) {
              job.bestSegmentAttempt[segIdx] = {
                path: chosenSegPath,
                interactionId: chosenInteractionId,
                score: evalResult.score,
                evalResult,
              };
            }

            if (evalResult.needsRetry && priorRetryCount < maxRetriesForSeg) {
              job.segmentRetryCounts[segIdx] = priorRetryCount + 1;
              job.phaseText = evalResult.isCutOffAtEnd
                ? `Refining pacing so ending finishes cleanly · Part ${segIdx + 1} of ${totalParts}...`
                : evalResult.hasAwkwardPause
                  ? `Removing pause & tightening flow · Part ${segIdx + 1} of ${totalParts}...`
                  : `Refining exact spoken wording · Part ${segIdx + 1} of ${totalParts}...`;

              const aiBeta = getGenAIClient('v1beta');
              let retryInteraction: InteractionVideoPayload;
              if (segIdx === 0) {
                const retryPrompt = job.turn1CompiledPromptBuilder(evalResult.reason);
                retryInteraction = (await aiBeta.interactions.create(
                  {
                    model: 'gemini-omni-1.2-flash',
                    input: [...job.turn1ImageParts, { type: 'text', text: retryPrompt }],
                    background: true,
                    store: true,
                    stream: false,
                    response_format: {
                      type: 'video',
                      aspect_ratio: job.aspectRatio,
                      duration: `${segTargetSec}s`,
                      resolution: job.resolution,
                    },
                  },
                  { timeout: 60000 }
                )) as unknown as InteractionVideoPayload;
              } else {
                const retryPrompt = buildContinuousPartPrompt(job, segIdx, evalResult.reason);
                retryInteraction = (await aiBeta.interactions.create(
                  {
                    model: 'gemini-omni-1.2-flash',
                    previous_interaction_id: job.prevSegmentCompletedInteractionId,
                    input: [...job.characterRefParts.slice(0, 6), { type: 'text', text: retryPrompt }],
                    background: true,
                    store: true,
                    stream: false,
                    response_format: {
                      type: 'video',
                      aspect_ratio: job.aspectRatio,
                      duration: `${Math.max(3, Math.min(10, segTargetSec))}s`,
                      resolution: job.resolution,
                    },
                  },
                  { timeout: 60000 }
                )) as unknown as InteractionVideoPayload;
              }

              const retryStatus = String(retryInteraction.status || '').toLowerCase();
              if (
                retryStatus === 'failed' ||
                retryStatus === 'cancelled' ||
                retryStatus === 'canceled' ||
                retryStatus === 'incomplete' ||
                retryStatus === 'budget_exceeded' ||
                retryStatus === 'error'
              ) {
                // Retry failed to start — gracefully keep best attempt and continue
                const best = job.bestSegmentAttempt[segIdx];
                if (best && fs.existsSync(best.path)) {
                  chosenSegPath = best.path;
                  chosenInteractionId = best.interactionId;
                  chosenEval = best.evalResult;
                } else {
                  chosenEval = evalResult;
                }
              } else if (retryStatus === 'completed') {
                await advanceContinuousClipJob(job, retryInteraction, outputFilePath);
                return;
              } else if (retryInteraction.id) {
                job.activeInteractionId = retryInteraction.id;
                return;
              }
            } else {
              const best = job.bestSegmentAttempt[segIdx];
              if (best && best.score > evalResult.score && fs.existsSync(best.path)) {
                chosenSegPath = best.path;
                chosenInteractionId = best.interactionId;
                chosenEval = best.evalResult;
              } else {
                chosenEval = evalResult;
              }
            }
          }
        }

        job.lastCompletedInteractionId = chosenInteractionId;

        const segMeta = await probeVideoMetadata(chosenSegPath);
        const segDur = segMeta.durationSec || segTargetSec;

        if (segIdx === 0 || !job.latestCombinedPath || !fs.existsSync(job.latestCombinedPath)) {
          job.latestCombinedPath = chosenSegPath;
          job.accumulatedDurationSec = segDur;
        } else if (segDur >= job.accumulatedDurationSec + segTargetSec - 1.5) {
          // Omni Flash returned the already-combined cumulative video directly
          job.latestCombinedPath = chosenSegPath;
          job.accumulatedDurationSec = segDur;
        } else {
          // Omni Flash returned the delta continuation segment — splice seamlessly while trimming dead inter-part silence
          const joinedPath = path.resolve(
            GENERATED_VIDEOS_DIR,
            `${job.fileKey}_cont_join${segIdx}_${stamp}.mp4`
          );
          if (!joinedPath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
            throw new Error('Invalid temporary join path for continuous clip.');
          }
          job.phaseText = `Joining continuous ${job.totalTargetSec}s take · Part ${segIdx + 1} of ${totalParts}...`;
          await concatTwoContinuousVideoFiles(job.latestCombinedPath, chosenSegPath, joinedPath, {
            trimJoinSilence: Boolean(job.spokenDialogue),
          });
          job.tempPaths.push(joinedPath);
          const joinedMeta = await probeVideoMetadata(joinedPath);
          job.latestCombinedPath = joinedPath;
          job.accumulatedDurationSec =
            joinedMeta.durationSec || job.accumulatedDurationSec + segDur;
        }

        // Emergency End-Cutoff Completion Tail: if the final segment STILL cut off the last words
        // even after retries and we still have headroom within 30s, append one short clean finishing tail!
        const nextIdx = segIdx + 1;
        if (
          nextIdx >= totalParts &&
          chosenEval &&
          chosenEval.isCutOffAtEnd &&
          chosenEval.unspokenTrailingWords &&
          !job.usedTailCompletionExtension &&
          job.accumulatedDurationSec < 28.0
        ) {
          const tailSec = Math.max(
            3,
            Math.min(
              5,
              Math.floor(30 - job.accumulatedDurationSec),
              Math.ceil(estimateSpeechWeight(chosenEval.unspokenTrailingWords) / 3.8 + 0.8)
            )
          );
          if (tailSec >= 3) {
            job.usedTailCompletionExtension = true;
            job.segmentPlan.push(tailSec);
            job.dialoguePlan.push(chosenEval.unspokenTrailingWords);
            job.totalTargetSec = Math.min(30, Math.round(job.accumulatedDurationSec + tailSec));
          }
        }

        const updatedTotalParts = job.segmentPlan.length;
        if (nextIdx >= updatedTotalParts) {
          // Final segment completed — write final video, trim any dead leading/trailing silence, and finalize
          job.phaseText = `Finalizing continuous ${job.totalTargetSec}s clip...`;
          if (!job.latestCombinedPath || !fs.existsSync(job.latestCombinedPath)) {
            throw new Error('Combined continuous clip file was not produced.');
          }
          fs.copyFileSync(job.latestCombinedPath, outputFilePath);
          if (job.spokenDialogue) {
            await trimExcessiveEdgeSilence(outputFilePath);
          }
          const finalMeta = job.plainWhiteBg
            ? await postProcessHoloBoxWhiteVideo(outputFilePath)
            : await probeVideoMetadata(outputFilePath);
          cleanupContinuousClipTempFiles(job);
          job.status = 'completed';
          job.videoUrl = `/api/videos/stream/${job.fileKey}`;
          job.durationSec = finalMeta.durationSec || job.totalTargetSec;
          job.phaseText = 'Completed';
          return;
        }

        // Dynamic Spoken-Boundary Carryover: if Part segIdx ended slightly early before finishing its last words,
        // seamlessly prepend those unspoken trailing words to the remaining parts so ZERO words are ever dropped!
        if (chosenEval) {
          const spokenWords = (chosenEval.transcript || expectedLine).split(/\s+/).filter(Boolean);
          job.lastSpokenTail = spokenWords.slice(-10).join(' ');
          if (chosenEval.unspokenTrailingWords && !job.usedTailCompletionExtension) {
            const remainingSlices = job.dialoguePlan.slice(nextIdx).filter(Boolean);
            const mergedRemaining = [chosenEval.unspokenTrailingWords, ...remainingSlices]
              .join(' ')
              .replace(/\s+/g, ' ')
              .trim();
            const reSplit = splitDialogueAcrossSegments(
              mergedRemaining,
              job.segmentPlan.slice(nextIdx)
            );
            for (let offset = 0; offset < reSplit.length; offset += 1) {
              job.dialoguePlan[nextIdx + offset] = reSplit[offset];
            }
          }
        } else if (expectedLine) {
          const tailWords = expectedLine.split(/\s+/).filter(Boolean);
          job.lastSpokenTail = tailWords.slice(-10).join(' ');
        }

        // Launch the next seamless video extension turn via previous_interaction_id (3s–10s)
        const nextSegSec = Math.max(3, Math.min(10, job.segmentPlan[nextIdx] || 8));
        const startSec = job.segmentPlan.slice(0, nextIdx).reduce((acc, s) => acc + s, 0);
        const endSec = startSec + nextSegSec;

        job.phaseText = job.usedTailCompletionExtension && nextIdx === updatedTotalParts - 1
          ? `Completing final spoken words cleanly (${nextSegSec}s tail)...`
          : `Extending continuous ${job.totalTargetSec}s clip · Part ${nextIdx + 1} of ${updatedTotalParts} (${startSec}–${endSec}s)...`;
        job.prevSegmentCompletedInteractionId = job.lastCompletedInteractionId;

        const continuationPrompt = buildContinuousPartPrompt(job, nextIdx);
        const aiBeta = getGenAIClient('v1beta');
        const extInput: Array<
          | { type: 'image'; mime_type: string; data: string }
          | { type: 'text'; text: string }
        > = [...job.characterRefParts.slice(0, 6), { type: 'text', text: continuationPrompt }];

        const nextInteraction = (await aiBeta.interactions.create(
          {
            model: 'gemini-omni-1.2-flash',
            previous_interaction_id: job.lastCompletedInteractionId,
            input: extInput,
            background: true,
            store: true,
            stream: false,
            response_format: {
              type: 'video',
              aspect_ratio: job.aspectRatio,
              duration: `${nextSegSec}s` as
                | '3s'
                | '4s'
                | '5s'
                | '6s'
                | '7s'
                | '8s'
                | '9s'
                | '10s',
              resolution: job.resolution,
            },
          },
          { timeout: 60000 }
        )) as unknown as InteractionVideoPayload;

        const nextStatus = String(nextInteraction.status || '').toLowerCase();
        if (
          nextStatus === 'failed' ||
          nextStatus === 'cancelled' ||
          nextStatus === 'canceled' ||
          nextStatus === 'incomplete' ||
          nextStatus === 'budget_exceeded' ||
          nextStatus === 'error'
        ) {
          throw new Error(
            extractInteractionError(
              nextInteraction,
              `Continuous video extension Part ${nextIdx + 1} ${nextStatus || 'failed'}.`
            )
          );
        }

        if (!nextInteraction.id && nextStatus !== 'completed') {
          throw new Error(
            `Continuous video extension Part ${nextIdx + 1} did not return an interaction ID.`
          );
        }

        job.currentSegmentIndex = nextIdx;
        if (nextInteraction.id) {
          job.activeInteractionId = nextInteraction.id;
        }

        if (nextStatus === 'completed') {
          await advanceContinuousClipJob(job, nextInteraction, outputFilePath);
        }
      } catch (err: unknown) {
        cleanupContinuousClipTempFiles(job);
        job.status = 'failed';
        job.error =
          err instanceof Error
            ? err.message
            : 'Continuous video extension failed during multi-part rendering.';
      } finally {
        job.isAdvancing = false;
      }
    })();
    job.advancePromise = runPromise;
    return runPromise;
  }

  // Deduplicated in-flight polls & non-blocking post-processing registry so large 1080p/4K
  // completed payloads + FFmpeg calibration + verbatim speech verification never hit HTTP proxy timeouts.
  interface ClipFinalizationJob {
    status: 'finalizing' | 'completed' | 'failed';
    fileKey: string;
    interactionId: string;
    phaseText?: string;
    videoUrl?: string;
    durationSec?: number;
    error?: string;
    startedAt: number;
    promise?: Promise<void>;
  }
  const clipFinalizationRegistry = new Map<string, ClipFinalizationJob>();
  const inFlightInteractionGets = new Map<string, Promise<InteractionVideoPayload>>();

  function pruneExpiredFinalizationJobs(): void {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [id, job] of clipFinalizationRegistry.entries()) {
      if (job.status !== 'finalizing' && job.startedAt < cutoff) {
        clipFinalizationRegistry.delete(id);
      }
    }
    for (const [id, contJob] of continuousClipRegistry.entries()) {
      if (contJob.status !== 'in_progress' && contJob.startedAt < cutoff) {
        cleanupContinuousClipTempFiles(contJob);
        continuousClipRegistry.delete(id);
      }
    }
    for (const [id, speechMeta] of singleClipSpeechVerifyRegistry.entries()) {
      if (speechMeta.startedAt < cutoff) {
        singleClipSpeechVerifyRegistry.delete(id);
      }
    }
  }

  // 3C-2. Poll Background Clip Generation / Reprompt Status (Short HTTP call, never hits proxy timeout)
  app.post('/api/projects/clips/poll', async (req: Request, res: Response) => {
    try {
      await verifyAuthorizedStudioCaller(req);
      pruneExpiredFinalizationJobs();

      const { interactionId, fileKey, isLoop, isOneShotBridge, plainWhiteBg } = req.body as {
        interactionId?: string;
        fileKey?: string;
        isLoop?: boolean;
        isOneShotBridge?: boolean;
        plainWhiteBg?: boolean;
      };

      if (!interactionId || interactionId.trim().length < 5 || interactionId.length > 220) {
        res.status(400).json({ error: 'Valid interactionId is required to check render status.' });
        return;
      }
      if (!fileKey || !SAFE_VIDEO_FILE_KEY_REGEX.test(fileKey)) {
        res.status(400).json({ error: 'Invalid deterministic video clip fileKey.' });
        return;
      }

      const trimmedInteractionId = interactionId.trim();
      const outputFilePath = path.resolve(GENERATED_VIDEOS_DIR, `${fileKey}.mp4`);
      if (!outputFilePath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
        res.status(400).json({ error: 'Invalid destination clip path.' });
        return;
      }

      // 0. Continuous multi-part clip state machine (16s–30s seamless video extension)
      const contJob = continuousClipRegistry.get(trimmedInteractionId);
      if (contJob && contJob.fileKey === fileKey) {
        if (contJob.status === 'completed' && contJob.videoUrl && fs.existsSync(outputFilePath)) {
          res.json({
            status: 'completed',
            videoUrl: contJob.videoUrl,
            interactionId: contJob.lastCompletedInteractionId || contJob.rootInteractionId,
            durationSec: contJob.durationSec || contJob.totalTargetSec,
          });
          return;
        }
        if (contJob.status === 'failed') {
          const errMsg = contJob.error || 'Continuous clip generation failed.';
          cleanupContinuousClipTempFiles(contJob);
          continuousClipRegistry.delete(trimmedInteractionId);
          res.json({ status: 'failed', error: errMsg });
          return;
        }
        if (contJob.isAdvancing && contJob.advancePromise) {
          await Promise.race([
            contJob.advancePromise,
            new Promise<void>((resolve) => setTimeout(resolve, 8000)),
          ]);
          const postAdvanceStatus = contJob.status as ContinuousClipJob['status'];
          if (postAdvanceStatus === 'completed' && contJob.videoUrl && fs.existsSync(outputFilePath)) {
            res.json({
              status: 'completed',
              videoUrl: contJob.videoUrl,
              interactionId: contJob.lastCompletedInteractionId || contJob.rootInteractionId,
              durationSec: contJob.durationSec || contJob.totalTargetSec,
            });
            return;
          }
          if (postAdvanceStatus === 'failed') {
            const errMsg = contJob.error || 'Continuous clip generation failed.';
            cleanupContinuousClipTempFiles(contJob);
            continuousClipRegistry.delete(trimmedInteractionId);
            res.json({ status: 'failed', error: errMsg });
            return;
          }
          res.json({
            status: 'in_progress',
            interactionStatus: 'extending',
            phaseText: contJob.phaseText,
          });
          return;
        }

        const activeSegId = contJob.activeInteractionId;
        let segPromise = inFlightInteractionGets.get(activeSegId);
        if (!segPromise) {
          const aiBeta = getGenAIClient('v1beta');
          segPromise = (aiBeta.interactions.get(
            activeSegId,
            undefined,
            { timeout: 120000 }
          ) as unknown as Promise<InteractionVideoPayload>).finally(() => {
            inFlightInteractionGets.delete(activeSegId);
          });
          inFlightInteractionGets.set(activeSegId, segPromise);
        }

        const contWaitSentinel = Symbol('cont_poll_still_downloading');
        const segResult = await Promise.race([
          segPromise,
          new Promise<typeof contWaitSentinel>((resolve) =>
            setTimeout(() => resolve(contWaitSentinel), 25000)
          ),
        ]);

        if (segResult === contWaitSentinel) {
          res.json({
            status: 'in_progress',
            interactionStatus: 'downloading',
            phaseText: contJob.phaseText,
          });
          return;
        }

        const segStatus = String(segResult.status || '').toLowerCase();
        if (segStatus === 'completed') {
          if (!contJob.isAdvancing) {
            void advanceContinuousClipJob(contJob, segResult, outputFilePath);
          }
          if (contJob.advancePromise) {
            await Promise.race([
              contJob.advancePromise,
              new Promise<void>((resolve) => setTimeout(resolve, 10000)),
            ]);
          }
          const nextStatus = contJob.status as ContinuousClipJob['status'];
          if (nextStatus === 'completed' && contJob.videoUrl && fs.existsSync(outputFilePath)) {
            res.json({
              status: 'completed',
              videoUrl: contJob.videoUrl,
              interactionId: contJob.lastCompletedInteractionId || contJob.rootInteractionId,
              durationSec: contJob.durationSec || contJob.totalTargetSec,
            });
            return;
          }
          if (nextStatus === 'failed') {
            const errMsg = contJob.error || 'Continuous clip generation failed.';
            cleanupContinuousClipTempFiles(contJob);
            continuousClipRegistry.delete(trimmedInteractionId);
            res.json({ status: 'failed', error: errMsg });
            return;
          }
          res.json({
            status: 'in_progress',
            interactionStatus: 'extending',
            phaseText: contJob.phaseText,
          });
          return;
        }

        if (
          segStatus === 'failed' ||
          segStatus === 'cancelled' ||
          segStatus === 'canceled' ||
          segStatus === 'incomplete' ||
          segStatus === 'budget_exceeded' ||
          segStatus === 'expired' ||
          segStatus === 'error' ||
          segStatus === 'requires_action'
        ) {
          const reason = extractInteractionError(
            segResult,
            `Continuous clip Part ${contJob.currentSegmentIndex + 1} ended with status "${segStatus}".`
          );
          contJob.status = 'failed';
          contJob.error = reason;
          cleanupContinuousClipTempFiles(contJob);
          continuousClipRegistry.delete(trimmedInteractionId);
          res.json({ status: 'failed', error: reason });
          return;
        }

        res.json({
          status: 'in_progress',
          interactionStatus: segStatus || 'in_progress',
          phaseText: contJob.phaseText,
        });
        return;
      }

      // 1. Check if this interaction is already finalizing or finalized on this instance
      const existingJob = clipFinalizationRegistry.get(trimmedInteractionId);
      if (existingJob && existingJob.fileKey === fileKey) {
        if (existingJob.status === 'completed' && existingJob.videoUrl && fs.existsSync(outputFilePath)) {
          res.json({
            status: 'completed',
            videoUrl: existingJob.videoUrl,
            interactionId: existingJob.interactionId,
            durationSec: existingJob.durationSec || 5,
          });
          return;
        }
        if (existingJob.status === 'failed') {
          clipFinalizationRegistry.delete(trimmedInteractionId);
          res.json({
            status: 'failed',
            error: existingJob.error || 'Video post-processing failed.',
          });
          return;
        }
        if (existingJob.status === 'finalizing') {
          res.json({
            status: 'in_progress',
            interactionStatus: 'finalizing',
            phaseText: existingJob.phaseText,
          });
          return;
        }
      }

      // 2. Deduplicated interactions.get with bounded timeout so completed payloads download cleanly without hanging
      let getPromise = inFlightInteractionGets.get(trimmedInteractionId);
      if (!getPromise) {
        const aiBeta = getGenAIClient('v1beta');
        getPromise = (aiBeta.interactions.get(
          trimmedInteractionId,
          undefined,
          { timeout: 45000 }
        ) as unknown as Promise<InteractionVideoPayload>).finally(() => {
          inFlightInteractionGets.delete(trimmedInteractionId);
        });
        // Prevent unhandled rejection noise if an earlier poll returned pollWaitSentinel
        getPromise.catch(() => {});
        inFlightInteractionGets.set(trimmedInteractionId, getPromise);
      }

      // Wait up to 15s for the get call; if a large completed payload is still downloading, return in_progress cleanly
      const pollWaitSentinel = Symbol('poll_still_downloading');
      const getResult = await Promise.race([
        getPromise,
        new Promise<typeof pollWaitSentinel>((resolve) =>
          setTimeout(() => resolve(pollWaitSentinel), 15000)
        ),
      ]);

      if (getResult === pollWaitSentinel) {
        res.json({
          status: 'in_progress',
          interactionStatus: 'downloading',
        });
        return;
      }

      const interaction = getResult;
      const status = String(interaction.status || '').toLowerCase();

      const finalizeLoopClipWithAutomaticRetry = async (params: {
        initialInteraction: InteractionVideoPayload | null;
        loopMeta?: LoopInteractionMeta;
        anchorImagePath?: string;
        treatAsOneShotBridge: boolean;
        jobRef: {
          status: 'finalizing' | 'completed' | 'failed';
          fileKey: string;
          interactionId: string;
          videoUrl?: string;
          durationSec?: number;
          phaseText?: string;
          error?: string;
          startedAt: number;
          promise?: Promise<void>;
        };
      }): Promise<{ durationSec: number }> => {
        const { initialInteraction, loopMeta, anchorImagePath, treatAsOneShotBridge, jobRef } = params;
        const targetSec = loopMeta?.targetDurationSec || (treatAsOneShotBridge ? 3 : 5);
        // Cap automatic retries to 2 total attempts (initial + 1 clean retry) so we never burn 3x daily video quota
        const maxLoopAttempts = loopMeta?.singleAnchorImage && loopMeta?.retryPrompt ? 2 : 1;
        let lastError: Error | null = null;

        try {
          for (let attempt = 1; attempt <= maxLoopAttempts; attempt += 1) {
            try {
              let attemptInteraction: InteractionVideoPayload | null =
                attempt === 1 ? initialInteraction : null;

              if (!attemptInteraction) {
                if (!loopMeta?.singleAnchorImage || !loopMeta?.retryPrompt) {
                  throw lastError || new Error('Loop clip render failed and cannot be retried.');
                }
                const modeLabel =
                  loopMeta.mode === 'listening'
                    ? 'listening loop'
                    : loopMeta.mode === 'speaking'
                      ? 'speaking loop'
                      : 'HoloBox clip';
                jobRef.phaseText = `Re-rendering fast ${targetSec}s ${modeLabel} (attempt ${attempt} of ${maxLoopAttempts})...`;

                // Always use concise 1-image prompt + fast 720p synthesis on retry (upscaled cleanly to targetWidth x targetHeight)
                const retryGenResolution: SupportedVideoResolution = '720p';
                const retryPromptClean =
                  loopMeta.mode === 'listening'
                    ? `Locked stationary 9:16 full-body camera on pure #FFFFFF white background. Animate the exact person in Image 1 (${loopMeta.characterName || 'the subject'}) continuously for ${targetSec} seconds as a warm attentive listener: visible gentle chest/shoulder breathing, bright open eyes looking directly at camera with 2 natural blinks, warm closed-mouth smile, and one slow gracious affirming nod around 2s–3s, returning smoothly to the exact Image 1 upright pose by ${targetSec}s. Keep face, garments, markings, handheld object(s), lighting, and pure #FFFFFF background 100% identical to Image 1.`
                    : loopMeta.mode === 'speaking'
                      ? `Locked stationary 9:16 full-body camera on pure #FFFFFF white background. Animate the exact person in Image 1 (${loopMeta.characterName || 'the subject'}) continuously for ${targetSec} seconds speaking warmly and naturally to the visitor: clear conversational lip/mouth movement, bright open eyes looking directly at camera with 2 natural blinks, calm rhythmic breathing and subtle expressive posture, settling smoothly back to the exact Image 1 closed-mouth upright pose by ${targetSec}s. Keep face, garments, markings, handheld object(s), lighting, and pure #FFFFFF background 100% identical to Image 1.`
                      : `${loopMeta.retryPrompt}\n\nRender a full ${targetSec}-second continuous 24fps video starting on Image 1 and returning smoothly to Image 1 by ${targetSec}s.`;

                const aiBeta = getGenAIClient('v1beta');
                let retryResp = (await aiBeta.interactions.create(
                  {
                    model: 'gemini-omni-1.2-flash',
                    input: [
                      loopMeta.singleAnchorImage,
                      { type: 'text', text: retryPromptClean },
                    ],
                    background: true,
                    store: true,
                    stream: false,
                    response_format: {
                      type: 'video',
                      aspect_ratio: loopMeta.aspectRatio || '9:16',
                      duration: `${targetSec}s`,
                      resolution: retryGenResolution,
                    },
                  },
                  { timeout: 45000 }
                )) as unknown as InteractionVideoPayload;

                const retryStartedMs = Date.now();
                const retryPollLimitMs = 85000;
                while (
                  retryResp.id &&
                  ![
                    'completed',
                    'failed',
                    'cancelled',
                    'canceled',
                    'incomplete',
                    'error',
                    'budget_exceeded',
                    'expired',
                  ].includes(String(retryResp.status || '').toLowerCase()) &&
                  Date.now() - retryStartedMs < retryPollLimitMs
                ) {
                  await new Promise((resolve) => setTimeout(resolve, 3000));
                  retryResp = (await aiBeta.interactions.get(
                    retryResp.id,
                    undefined,
                    { timeout: 45000 }
                  )) as unknown as InteractionVideoPayload;
                }

                const retryStatus = String(retryResp.status || '').toLowerCase();
                if (retryStatus !== 'completed') {
                  if (retryResp.id && retryStatus === 'in_progress') {
                    void aiBeta.interactions.cancel(retryResp.id).catch(() => {});
                  }
                  const retryErrText = extractInteractionError(
                    retryResp,
                    `Retry ${attempt} timed out or ended with status "${retryStatus || 'failed'}".`
                  );
                  const errObj = new Error(retryErrText);
                  if (isNonRetryableInteractionError(retryResp, retryErrText)) {
                    throw Object.assign(errObj, { nonRetryable: true });
                  }
                  throw errObj;
                }
                attemptInteraction = retryResp;
                if (retryResp.id) {
                  jobRef.interactionId = retryResp.id;
                }
              }

              jobRef.phaseText = `Calibrating ${targetSec}s seamless HoloBox loop...`;
              await saveInteractionVideoToFile(attemptInteraction, outputFilePath);
              const meta = await makeSeamlessLoopVideo(outputFilePath, {
                anchorImagePath,
                isOneShotBridge: treatAsOneShotBridge,
                targetDurationSec: targetSec,
                targetWidth: loopMeta?.targetWidth,
                targetHeight: loopMeta?.targetHeight,
                keepAnchorFile: true,
              });
              const finalCheck = await inspectPlayableVideoFile(outputFilePath);
              if (!finalCheck.valid || finalCheck.durationSec < targetSec - 0.35) {
                throw new Error(
                  finalCheck.reason ||
                    `Finalized loop duration (${finalCheck.durationSec}s) did not reach ${targetSec}s.`
                );
              }
              return { durationSec: meta.durationSec };
            } catch (attemptErr: unknown) {
              const isHardStop = Boolean(
                attemptErr &&
                  typeof attemptErr === 'object' &&
                  'nonRetryable' in attemptErr &&
                  (attemptErr as { nonRetryable?: boolean }).nonRetryable
              );
              lastError =
                attemptErr instanceof Error
                  ? attemptErr
                  : new Error('Loop clip render produced an empty or unreadable video.');
              console.warn(
                `[HoloBox loop attempt ${attempt}/${maxLoopAttempts}] failed for ${fileKey}:`,
                lastError.message
              );
              if (fs.existsSync(outputFilePath)) {
                try {
                  fs.unlinkSync(outputFilePath);
                } catch {
                  // ignore cleanup error
                }
              }
              if (
                isHardStop ||
                isNonRetryableInteractionError(null, lastError.message) ||
                attempt >= maxLoopAttempts
              ) {
                throw lastError;
              }
            }
          }
          throw lastError || new Error('Failed to generate a playable 5s loop video.');
        } finally {
          if (anchorImagePath && fs.existsSync(anchorImagePath)) {
            try {
              fs.unlinkSync(anchorImagePath);
            } catch {
              // ignore anchor cleanup error
            }
          }
        }
      };

      if (status === 'completed') {
        // Re-check in case a concurrent poll already started finalization
        let job = clipFinalizationRegistry.get(trimmedInteractionId);
        if (!job || job.fileKey !== fileKey) {
          const loopMeta = loopInteractionRegistry.get(trimmedInteractionId);
          const fallbackAnchorPath = path.resolve(GENERATED_VIDEOS_DIR, `${fileKey}_anchor.png`);
          const anchorImagePath =
            loopMeta?.anchorPath ||
            (fallbackAnchorPath.startsWith(GENERATED_VIDEOS_DIR + path.sep) &&
            fs.existsSync(fallbackAnchorPath)
              ? fallbackAnchorPath
              : undefined);
          const shouldRunAnchorSeamless =
            Boolean(isLoop) || Boolean(isOneShotBridge) || Boolean(loopMeta);
          const treatAsOneShotBridge =
            loopMeta !== undefined ? !loopMeta.isRepeatingLoop : Boolean(isOneShotBridge);
          const shouldCleanHoloBoxWhite =
            !shouldRunAnchorSeamless &&
            (Boolean(plainWhiteBg) || plainWhiteInteractionRegistry.has(trimmedInteractionId));
          const singleSpeechMeta = !shouldRunAnchorSeamless
            ? singleClipSpeechVerifyRegistry.get(trimmedInteractionId)
            : undefined;
          loopInteractionRegistry.delete(trimmedInteractionId);
          plainWhiteInteractionRegistry.delete(trimmedInteractionId);
          singleClipSpeechVerifyRegistry.delete(trimmedInteractionId);

          job = {
            status: 'finalizing',
            fileKey,
            interactionId: interaction.id || trimmedInteractionId,
            phaseText: 'Finalizing and calibrating video...',
            startedAt: Date.now(),
          };
          job.promise = (async () => {
            try {
              if (shouldRunAnchorSeamless) {
                const meta = await finalizeLoopClipWithAutomaticRetry({
                  initialInteraction: interaction,
                  loopMeta,
                  anchorImagePath,
                  treatAsOneShotBridge,
                  jobRef: job!,
                });
                job!.status = 'completed';
                job!.videoUrl = `/api/videos/stream/${fileKey}`;
                job!.durationSec = meta.durationSec;
                return;
              }

              await saveInteractionVideoToFile(interaction, outputFilePath);

              // Single-part clip verbatim spoken-word, pause, & end-cutoff verification (up to 2 corrective retries)
              if (singleSpeechMeta && singleSpeechMeta.expectedLine) {
                job!.phaseText = 'Verifying pacing & exact spoken words...';
                const [transcript1, pacing1] = await Promise.all([
                  transcribeVideoSegmentAudio(outputFilePath),
                  analyzeSegmentAudioPacing(outputFilePath),
                ]);
                if (transcript1) {
                  let bestEval = evaluateSpokenVerbatimMatch(
                    singleSpeechMeta.expectedLine,
                    transcript1,
                    { audioPacing: pacing1, isFinalSegment: true }
                  );
                  let bestBackupPath = '';

                  if (bestEval.needsRetry) {
                    bestBackupPath = `${outputFilePath}.best_${Date.now()}.mp4`;
                    fs.copyFileSync(outputFilePath, bestBackupPath);
                    let latestEval = bestEval;
                    const maxSingleRetries = 2;

                    try {
                      for (let attempt = 1; attempt <= maxSingleRetries; attempt += 1) {
                        if (!latestEval.needsRetry) break;

                        job!.phaseText = latestEval.isCutOffAtEnd
                          ? `Adjusting speech pace so ending finishes cleanly (attempt ${attempt + 1})...`
                          : latestEval.hasAwkwardPause
                            ? `Eliminating pause & smoothing pacing (attempt ${attempt + 1})...`
                            : `Refining exact spoken wording (attempt ${attempt + 1})...`;

                        // On attempt 2, if still cut off at the end and text is physically dense for the requested duration,
                        // gently allow +2s headroom (capped at 15s) so the speaker finishes cleanly instead of chopping off!
                        let retryDuration = singleSpeechMeta.duration;
                        if (attempt >= 2 && latestEval.isCutOffAtEnd && singleSpeechMeta.requestedSec < 15) {
                          const pacingProfile = computeSpeechPacingProfile(
                            singleSpeechMeta.expectedLine,
                            singleSpeechMeta.requestedSec,
                            true
                          );
                          if (pacingProfile.requiredSyllablesPerSec >= 4.4) {
                            const bumpedSec = Math.min(15, singleSpeechMeta.requestedSec + 2);
                            retryDuration = `${bumpedSec}s`;
                          }
                        }

                        const aiBeta = getGenAIClient('v1beta');
                        const retryPrompt = singleSpeechMeta.buildPrompt(latestEval.reason);
                        let retryResp = (await aiBeta.interactions.create(
                          {
                            model: 'gemini-omni-1.2-flash',
                            input: [
                              ...singleSpeechMeta.imageParts,
                              { type: 'text', text: retryPrompt },
                            ],
                            background: true,
                            store: true,
                            stream: false,
                            response_format: {
                              type: 'video',
                              aspect_ratio: singleSpeechMeta.aspectRatio,
                              duration: retryDuration,
                              resolution: singleSpeechMeta.resolution,
                            },
                          },
                          { timeout: 60000 }
                        )) as unknown as InteractionVideoPayload;

                        const retryStartedMs = Date.now();
                        while (
                          retryResp.id &&
                          !['completed', 'failed', 'cancelled', 'canceled', 'incomplete', 'error', 'budget_exceeded'].includes(
                            String(retryResp.status || '').toLowerCase()
                          ) &&
                          Date.now() - retryStartedMs < 240000
                        ) {
                          await new Promise((resolve) => setTimeout(resolve, 4000));
                          retryResp = (await aiBeta.interactions.get(
                            retryResp.id,
                            undefined,
                            { timeout: 120000 }
                          )) as unknown as InteractionVideoPayload;
                        }

                        if (String(retryResp.status || '').toLowerCase() === 'completed') {
                          await saveInteractionVideoToFile(retryResp, outputFilePath);
                          const [retryTranscript, retryPacing] = await Promise.all([
                            transcribeVideoSegmentAudio(outputFilePath),
                            analyzeSegmentAudioPacing(outputFilePath),
                          ]);
                          if (retryTranscript) {
                            latestEval = evaluateSpokenVerbatimMatch(
                              singleSpeechMeta.expectedLine,
                              retryTranscript,
                              { audioPacing: retryPacing, isFinalSegment: true }
                            );
                            if (latestEval.score > bestEval.score) {
                              bestEval = latestEval;
                              fs.copyFileSync(outputFilePath, bestBackupPath);
                              if (retryResp.id) {
                                job!.interactionId = retryResp.id;
                              }
                            }
                          }
                        } else {
                          break;
                        }
                      }
                    } catch {
                      // Fall back cleanly to highest-scoring take
                    } finally {
                      if (bestBackupPath && fs.existsSync(bestBackupPath)) {
                        fs.copyFileSync(bestBackupPath, outputFilePath);
                        try {
                          fs.unlinkSync(bestBackupPath);
                        } catch {
                          // ignore cleanup error
                        }
                      }
                    }
                  }
                }

                // Trim excessive dead silence at the very start or end of spoken clips
                await trimExcessiveEdgeSilence(outputFilePath);
              }

              job!.phaseText = 'Finalizing and calibrating video...';
              const meta = shouldCleanHoloBoxWhite
                ? await postProcessHoloBoxWhiteVideo(outputFilePath)
                : await probeVideoMetadata(outputFilePath);
              job!.status = 'completed';
              job!.videoUrl = `/api/videos/stream/${fileKey}`;
              job!.durationSec = meta.durationSec;
            } catch (finalErr: unknown) {
              job!.status = 'failed';
              job!.error =
                finalErr instanceof Error
                  ? finalErr.message
                  : 'Failed to save and calibrate generated video.';
            }
          })();
          clipFinalizationRegistry.set(trimmedInteractionId, job);
        }

        // Wait up to 12s so fast clips return immediately; heavy 1080p/4K FFmpeg finishes cleanly on the next poll
        if (job.status === 'finalizing' && job.promise) {
          await Promise.race([
            job.promise,
            new Promise<void>((resolve) => setTimeout(resolve, 12000)),
          ]);
        }

        if (job.status === 'completed' && job.videoUrl) {
          res.json({
            status: 'completed',
            videoUrl: job.videoUrl,
            interactionId: job.interactionId,
            durationSec: job.durationSec || 5,
          });
          return;
        }
        if (job.status === 'failed') {
          const errMsg = job.error || 'Failed to finalize generated video.';
          clipFinalizationRegistry.delete(trimmedInteractionId);
          res.json({
            status: 'failed',
            error: errMsg,
          });
          return;
        }

        res.json({
          status: 'in_progress',
          interactionStatus: 'finalizing',
          phaseText: job.phaseText,
        });
        return;
      }

      if (
        status === 'failed' ||
        status === 'cancelled' ||
        status === 'canceled' ||
        status === 'incomplete' ||
        status === 'budget_exceeded' ||
        status === 'expired' ||
        status === 'error' ||
        status === 'requires_action'
      ) {
        const failedMeta = loopInteractionRegistry.get(trimmedInteractionId);
        const failedReasonPreview = extractInteractionError(
          interaction,
          `Video generation ended with status "${status}".`
        );
        const nonRetryableFailure = isNonRetryableInteractionError(
          interaction,
          failedReasonPreview
        );
        // Automatically retry ONLY genuine transient failures (NEVER retry rate limits, daily quota exhaustion, safety blocks, or cancellations)
        if (
          failedMeta &&
          failedMeta.singleAnchorImage &&
          failedMeta.retryPrompt &&
          !nonRetryableFailure &&
          status !== 'cancelled' &&
          status !== 'canceled' &&
          status !== 'budget_exceeded'
        ) {
          loopInteractionRegistry.delete(trimmedInteractionId);
          const anchorImagePath = failedMeta.anchorPath;
          const treatAsOneShotBridge = !failedMeta.isRepeatingLoop;
          const retryJob: {
            status: 'finalizing' | 'completed' | 'failed';
            fileKey: string;
            interactionId: string;
            videoUrl?: string;
            durationSec?: number;
            phaseText?: string;
            error?: string;
            startedAt: number;
            promise?: Promise<void>;
          } = {
            status: 'finalizing',
            fileKey,
            interactionId: trimmedInteractionId,
            phaseText: `Retrying ${failedMeta.targetDurationSec}s loop generation automatically...`,
            startedAt: Date.now(),
          };
          retryJob.promise = (async () => {
            try {
              const meta = await finalizeLoopClipWithAutomaticRetry({
                initialInteraction: null,
                loopMeta: failedMeta,
                anchorImagePath,
                treatAsOneShotBridge,
                jobRef: retryJob,
              });
              retryJob.status = 'completed';
              retryJob.videoUrl = `/api/videos/stream/${fileKey}`;
              retryJob.durationSec = meta.durationSec;
            } catch (retryErr: unknown) {
              retryJob.status = 'failed';
              retryJob.error =
                retryErr instanceof Error
                  ? retryErr.message
                  : `Video generation ended with status "${status}".`;
            }
          })();
          clipFinalizationRegistry.set(trimmedInteractionId, retryJob);
          res.json({
            status: 'in_progress',
            interactionStatus: 'finalizing',
            phaseText: retryJob.phaseText,
          });
          return;
        }

        if (failedMeta?.anchorPath && fs.existsSync(failedMeta.anchorPath)) {
          try {
            fs.unlinkSync(failedMeta.anchorPath);
          } catch {
            // ignore cleanup error
          }
        }
        loopInteractionRegistry.delete(trimmedInteractionId);
        plainWhiteInteractionRegistry.delete(trimmedInteractionId);
        const reason = extractInteractionError(
          interaction,
          `Video generation ended with status "${status}".`
        );
        res.json({
          status: 'failed',
          error: reason,
        });
        return;
      }

      // Stall watchdog for 3s–5s HoloBox loops: if an upstream job sits stuck in in_progress
      // past the expected render window, cancel it immediately and trigger a fast 720p retry
      // instead of waiting 300+ seconds to time out.
      const activeLoopMeta = loopInteractionRegistry.get(trimmedInteractionId);
      if (
        activeLoopMeta &&
        activeLoopMeta.singleAnchorImage &&
        activeLoopMeta.retryPrompt &&
        !clipFinalizationRegistry.has(trimmedInteractionId)
      ) {
        const stallThresholdMs =
          activeLoopMeta.mode === 'listening' || activeLoopMeta.mode === 'idle' ? 75000 : 105000;
        const elapsedMs = Date.now() - (activeLoopMeta.startedAt || 0);
        if (elapsedMs >= stallThresholdMs) {
          console.warn(
            `[HoloBox loop stall watchdog] ${activeLoopMeta.mode} job ${trimmedInteractionId} stalled for ${Math.round(
              elapsedMs / 1000
            )}s — cancelling and restarting fast 720p retry.`
          );
          loopInteractionRegistry.delete(trimmedInteractionId);
          const aiBetaCancel = getGenAIClient('v1beta');
          void aiBetaCancel.interactions.cancel(trimmedInteractionId).catch(() => {});

          const stallRetryJob: ClipFinalizationJob = {
            status: 'finalizing',
            fileKey,
            interactionId: trimmedInteractionId,
            phaseText: `Render took too long — restarting fast ${activeLoopMeta.targetDurationSec}s ${
              activeLoopMeta.mode === 'listening' ? 'listening loop' : 'HoloBox clip'
            }...`,
            startedAt: Date.now(),
          };
          stallRetryJob.promise = (async () => {
            try {
              const meta = await finalizeLoopClipWithAutomaticRetry({
                initialInteraction: null,
                loopMeta: activeLoopMeta,
                anchorImagePath: activeLoopMeta.anchorPath,
                treatAsOneShotBridge: !activeLoopMeta.isRepeatingLoop,
                jobRef: stallRetryJob,
              });
              stallRetryJob.status = 'completed';
              stallRetryJob.videoUrl = `/api/videos/stream/${fileKey}`;
              stallRetryJob.durationSec = meta.durationSec;
            } catch (retryErr: unknown) {
              stallRetryJob.status = 'failed';
              stallRetryJob.error =
                retryErr instanceof Error
                  ? retryErr.message
                  : 'Loop generation stalled and automatic retry failed.';
            }
          })();
          clipFinalizationRegistry.set(trimmedInteractionId, stallRetryJob);
          res.json({
            status: 'in_progress',
            interactionStatus: 'finalizing',
            phaseText: stallRetryJob.phaseText,
          });
          return;
        }
      }

      res.json({
        status: 'in_progress',
        interactionStatus: status || 'in_progress',
      });
    } catch (err: unknown) {
      console.error('Project clip poll error:', err);
      const { status, message } = formatGeminiRouteError(err, 'Failed to check video render status.');
      res.status(status).json({ error: message });
    }
  });

  // 3C-3. Cancel an In-Progress Background Clip Interaction (best-effort)
  app.post('/api/projects/clips/cancel', async (req: Request, res: Response) => {
    try {
      await verifyAuthorizedStudioCaller(req);
      const { interactionId } = req.body as { interactionId?: string };
      if (interactionId && interactionId.trim().length >= 5 && interactionId.length <= 220) {
        const trimmedId = interactionId.trim();
        const contJob = continuousClipRegistry.get(trimmedId);
        const idsToCancel = new Set<string>([trimmedId]);
        if (contJob) {
          contJob.status = 'failed';
          contJob.error = 'Render cancelled by user.';
          if (contJob.activeInteractionId) {
            idsToCancel.add(contJob.activeInteractionId);
          }
          cleanupContinuousClipTempFiles(contJob);
          continuousClipRegistry.delete(trimmedId);
        }
        const aiBeta = getGenAIClient('v1beta');
        for (const cancelId of idsToCancel) {
          try {
            await aiBeta.interactions.cancel(cancelId);
          } catch (cancelErr) {
            console.warn(
              'Background interaction cancel notice:',
              cancelErr instanceof Error ? cancelErr.message : cancelErr
            );
          }
        }
      }
      res.json({ ok: true });
    } catch (err: unknown) {
      const { status, message } = formatGeminiRouteError(err, 'Unable to cancel video interaction.');
      res.status(status).json({ error: message });
    }
  });

  // 3D. FFmpeg Server-Side Assembly: Trim, Speed, Audio, Transitions, Captions & Stitch Multi-Scene Film
  app.post('/api/projects/render', async (req: Request, res: Response) => {
    const tempFiles: string[] = [];
    try {
      const caller = await verifyAuthorizedStudioCaller(req);
      const {
        projectId,
        projectTitle = '',
        renderVersion = 1,
        aspectRatio = '16:9',
        resolution = '1080p',
        visualPreset,
        plainWhiteBg = false,
        clips = [],
      } = req.body as {
        projectId: string;
        projectTitle?: string;
        renderVersion?: number;
        aspectRatio?: '16:9' | '9:16';
        resolution?: SupportedVideoResolution;
        visualPreset?: string;
        plainWhiteBg?: boolean;
        clips: Array<{
          fileKey: string;
          driveFileId?: string;
          sceneNumber?: number;
          sceneTitle?: string;
          revision?: number;
          trimStartSec: number;
          trimEndSec: number;
          playbackRate: number;
          volume: number;
          transition: 'cut' | 'fade' | 'crossfade';
          captionText?: string;
        }>;
      };

      if (!projectId || !/^proj_[0-9]+$/.test(projectId)) {
        res.status(400).json({ error: 'Invalid project identifier.' });
        return;
      }
      const safeVersion = Math.max(1, Math.min(10000, Math.round(Number(renderVersion) || 1)));
      if (!Array.isArray(clips) || clips.length === 0 || clips.length > 30) {
        res.status(400).json({ error: 'Provide between 1 and 30 completed clips to render.' });
        return;
      }

      const resolvedRes = resolveVideoResolution(resolution, '1080p');
      const { width: targetW, height: targetH } = getTargetVideoDimensions(
        aspectRatio === '9:16' ? '9:16' : '16:9',
        resolvedRes
      );
      const isPlainWhiteRender =
        Boolean(plainWhiteBg) || visualPreset === 'holobox_pure_white';
      const padColor = isPlainWhiteRender ? '0xFFFFFF' : 'black';
      const fadeColorArg = isPlainWhiteRender ? ':color=white' : '';

      const hasFont = FFMPEG_SUPPORTS_DRAWTEXT && fs.existsSync(FFMPEG_CAPTION_FONT);
      const renderStamp = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
      const segmentPaths: string[] = [];

      for (let idx = 0; idx < clips.length; idx++) {
        const clip = clips[idx];
        const safeClipRev = Math.max(1, Math.round(Number(clip.revision) || 1));
        const rawKey = String(clip.fileKey || '').trim();
        const safeFileKey = SAFE_VIDEO_FILE_KEY_REGEX.test(rawKey)
          ? rawKey
          : `${projectId}_clip_${idx + 1}_v${safeClipRev}`;

        let found = resolveExistingVideoFile(safeFileKey);
        if (!found) {
          const restored = await restoreVideoFileFromGoogleDrive(req, caller, {
            fileKey: safeFileKey,
            driveFileId: typeof clip.driveFileId === 'string' ? clip.driveFileId : undefined,
            projectTitle: String(projectTitle || ''),
            sceneNumber: Number(clip.sceneNumber) || idx + 1,
            sceneTitle: typeof clip.sceneTitle === 'string' ? clip.sceneTitle : undefined,
            revision: safeClipRev,
          });
          if (restored) {
            found = { filePath: restored.filePath, contentType: restored.contentType };
          }
        }
        if (!found) {
          const clipLabel = clip.sceneTitle ? `"${clip.sceneTitle}"` : safeFileKey;
          res.status(404).json({
            error: `Scene #${idx + 1} (${clipLabel}) is not cached on this server and could not be restored from Google Drive. Open that scene or regenerate it before rendering.`,
          });
          return;
        }

        const meta = await probeVideoMetadata(found.filePath);
        const safeDuration =
          Number.isFinite(meta.durationSec) && meta.durationSec > 0.2 ? meta.durationSec : 8;
        const startSec = Math.max(
          0,
          Math.min(Number(clip.trimStartSec) || 0, Math.max(0, safeDuration - 0.5))
        );
        const rawEnd = Number(clip.trimEndSec);
        const endSec =
          Number.isFinite(rawEnd) && rawEnd > startSec + 0.1
            ? Math.min(rawEnd, safeDuration)
            : safeDuration;
        const trimmedSpan = Math.max(0.5, endSec - startSec);
        const isTrimmed = startSec > 0.05 || endSec < safeDuration - 0.05;
        const rate =
          clip.playbackRate === 0.75 || clip.playbackRate === 1.25 ? clip.playbackRate : 1;
        const effectiveOutDuration = Math.max(0.4, trimmedSpan / rate);
        const volRatio = Math.max(0, Math.min(100, Number(clip.volume ?? 100))) / 100;
        const transition = clip.transition || 'cut';

        const vFilters: string[] = [
          `scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease:flags=lanczos`,
          `pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:${padColor}`,
          'setsar=1',
          'fps=30',
        ];
        if (isPlainWhiteRender) {
          vFilters.push(HOLOBOX_WHITE_CURVE_FILTER);
        }
        vFilters.push('format=yuv420p', `setpts=(PTS-STARTPTS)/${rate}`);

        const cleanCaption = escapeFfmpegDrawtext(String(clip.captionText || ''));
        if (cleanCaption && hasFont) {
          const fontSize = resolvedRes === '4k' ? 68 : resolvedRes === '1080p' ? 34 : 24;
          vFilters.push(
            `drawtext=fontfile=${FFMPEG_CAPTION_FONT}:text='${cleanCaption}':fontcolor=white:fontsize=${fontSize}:box=1:boxcolor=black@0.62:boxborderw=12:x=(w-text_w)/2:y=h-text_h-42`
          );
        }

        if (transition === 'fade' || transition === 'crossfade') {
          const fadeDur = Math.min(0.45, effectiveOutDuration / 3);
          const fadeOutStart = Math.max(0, effectiveOutDuration - fadeDur).toFixed(2);
          if (idx > 0 || transition === 'fade') {
            vFilters.push(`fade=t=in:st=0:d=${fadeDur.toFixed(2)}${fadeColorArg}`);
          }
          vFilters.push(`fade=t=out:st=${fadeOutStart}:d=${fadeDur.toFixed(2)}${fadeColorArg}`);
        }

        const segPath = path.resolve(GENERATED_VIDEOS_DIR, `tmp_seg_${renderStamp}_${idx}.mp4`);
        tempFiles.push(segPath);

        const baseInputArgs: string[] = ['-y'];
        if (isTrimmed) {
          if (startSec > 0.05) {
            baseInputArgs.push('-ss', startSec.toFixed(2));
          }
          baseInputArgs.push('-t', trimmedSpan.toFixed(2));
        }
        baseInputArgs.push('-i', found.filePath);

        const buildSilentSegmentArgs = (): string[] => [
          ...baseInputArgs,
          '-f',
          'lavfi',
          '-t',
          effectiveOutDuration.toFixed(2),
          '-i',
          'anullsrc=channel_layout=stereo:sample_rate=44100',
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-vf',
          vFilters.join(','),
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '19',
          '-pix_fmt',
          'yuv420p',
          '-video_track_timescale',
          '90000',
          '-c:a',
          'aac',
          '-ar',
          '44100',
          '-ac',
          '2',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          '-shortest',
          segPath,
        ];

        if (meta.hasAudio) {
          const aFilters: string[] = [`atempo=${rate}`, `volume=${volRatio.toFixed(2)}`];
          if (transition === 'fade' || transition === 'crossfade') {
            const fadeDur = Math.min(0.45, effectiveOutDuration / 3);
            const fadeOutStart = Math.max(0, effectiveOutDuration - fadeDur).toFixed(2);
            if (idx > 0 || transition === 'fade') {
              aFilters.push(`afade=t=in:st=0:d=${fadeDur.toFixed(2)}`);
            }
            aFilters.push(`afade=t=out:st=${fadeOutStart}:d=${fadeDur.toFixed(2)}`);
          }
          const audioArgs: string[] = [
            ...baseInputArgs,
            '-map',
            '0:v:0',
            '-map',
            '0:a:0',
            '-vf',
            vFilters.join(','),
            '-af',
            aFilters.join(','),
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '19',
            '-pix_fmt',
            'yuv420p',
            '-video_track_timescale',
            '90000',
            '-c:a',
            'aac',
            '-ar',
            '44100',
            '-ac',
            '2',
            '-b:a',
            '128k',
            '-movflags',
            '+faststart',
            segPath,
          ];
          try {
            await execFileAsync(FFMPEG_BIN, audioArgs, { timeout: 240000 });
          } catch (segAudioErr) {
            console.warn(
              `[projects/render] Audio pass failed on clip #${idx + 1} (${safeFileKey}), retrying with silent track:`,
              segAudioErr instanceof Error ? segAudioErr.message : segAudioErr
            );
            await execFileAsync(FFMPEG_BIN, buildSilentSegmentArgs(), { timeout: 240000 });
          }
        } else {
          await execFileAsync(FFMPEG_BIN, buildSilentSegmentArgs(), { timeout: 240000 });
        }

        segmentPaths.push(segPath);
      }

      const finalKey = `${projectId}_final_v${safeVersion}`;
      const finalOutputPath = path.resolve(GENERATED_VIDEOS_DIR, `${finalKey}.mp4`);
      if (!finalOutputPath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
        res.status(400).json({ error: 'Invalid render output path.' });
        return;
      }

      if (segmentPaths.length === 1) {
        fs.copyFileSync(segmentPaths[0], finalOutputPath);
      } else {
        const concatListPath = path.resolve(GENERATED_VIDEOS_DIR, `tmp_concat_${renderStamp}.txt`);
        tempFiles.push(concatListPath);
        const listBody = segmentPaths
          .map((p) => `file '${p.replace(/'/g, "'\\''")}'`)
          .join('\n');
        fs.writeFileSync(concatListPath, listBody, 'utf8');

        let concatSucceeded = false;
        try {
          await execFileAsync(
            FFMPEG_BIN,
            [
              '-y',
              '-f',
              'concat',
              '-safe',
              '0',
              '-i',
              concatListPath,
              '-c',
              'copy',
              '-movflags',
              '+faststart',
              finalOutputPath,
            ],
            { timeout: 180000 }
          );
          if (fs.existsSync(finalOutputPath) && fs.statSync(finalOutputPath).size > 1024) {
            concatSucceeded = true;
          }
        } catch (copyConcatErr) {
          console.warn(
            '[projects/render] Fast concat copy failed, falling back to full re-encode concat:',
            copyConcatErr instanceof Error ? copyConcatErr.message : copyConcatErr
          );
        }

        if (!concatSucceeded) {
          await execFileAsync(
            FFMPEG_BIN,
            [
              '-y',
              '-f',
              'concat',
              '-safe',
              '0',
              '-i',
              concatListPath,
              '-c:v',
              'libx264',
              '-preset',
              'veryfast',
              '-crf',
              '20',
              '-pix_fmt',
              'yuv420p',
              '-c:a',
              'aac',
              '-ar',
              '44100',
              '-ac',
              '2',
              '-b:a',
              '128k',
              '-movflags',
              '+faststart',
              finalOutputPath,
            ],
            { timeout: 240000 }
          );
        }
      }

      const finalMeta = await probeVideoMetadata(finalOutputPath);
      res.json({
        videoUrl: `/api/videos/stream/${finalKey}`,
        durationSec: finalMeta.durationSec,
      });
    } catch (err: unknown) {
      console.error('Project FFmpeg render error:', err);
      const ffmpegStderr =
        err && typeof err === 'object' && 'stderr' in err
          ? String((err as { stderr?: unknown }).stderr || '')
              .trim()
              .split('\n')
              .slice(-2)
              .join(' ')
              .slice(0, 220)
          : '';
      const { status, message } = formatGeminiRouteError(
        err,
        ffmpegStderr
          ? `Unable to render full project video (${ffmpegStderr}).`
          : 'Unable to stitch and render full project video.'
      );
      res.status(status).json({ error: message });
    } finally {
      for (const tmp of tempFiles) {
        try {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch {
          // Ignore temp cleanup failure
        }
      }
    }
  });

  // 3E. Copy a Rendered Project MP4 into a Standalone Archive Video File (vid_{seq}.mp4)
  app.post('/api/projects/publish-file', async (req: Request, res: Response) => {
    try {
      const caller = await verifyAuthorizedStudioCaller(req);
      const { sourceFileKey, targetVideoId, driveFileId, projectTitle, renderVersion } =
        req.body as {
          sourceFileKey: string;
          targetVideoId: string;
          driveFileId?: string;
          projectTitle?: string;
          renderVersion?: number;
        };
      if (!sourceFileKey || !/^proj_[0-9]+_final(?:_v[0-9]+)?$/.test(sourceFileKey)) {
        res.status(400).json({ error: 'Invalid rendered project file key.' });
        return;
      }
      if (!targetVideoId || !/^vid_[0-9]+$/.test(targetVideoId)) {
        res.status(400).json({ error: 'Invalid target archive videoId.' });
        return;
      }

      let existing = resolveExistingVideoFile(sourceFileKey);
      if (!existing) {
        const restored = await restoreVideoFileFromGoogleDrive(req, caller, {
          fileKey: sourceFileKey,
          driveFileId: typeof driveFileId === 'string' ? driveFileId : undefined,
          projectTitle: typeof projectTitle === 'string' ? projectTitle : undefined,
          isRenderedFilm: true,
          renderVersion: Number(renderVersion) || undefined,
        });
        if (restored) {
          existing = { filePath: restored.filePath, contentType: restored.contentType };
        }
      }
      if (!existing) {
        res.status(404).json({
          error:
            'Rendered project film is not cached on this instance and could not be restored from Google Drive. Please re-export the video first.',
        });
        return;
      }

      const destPath = path.resolve(GENERATED_VIDEOS_DIR, `${targetVideoId}.mp4`);
      if (!destPath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
        res.status(400).json({ error: 'Invalid destination path.' });
        return;
      }

      fs.copyFileSync(existing.filePath, destPath);
      res.json({ videoUrl: `/api/videos/stream/${targetVideoId}` });
    } catch (err: unknown) {
      const { status, message } = formatGeminiRouteError(
        err,
        'Unable to publish rendered film to archive.'
      );
      res.status(status).json({ error: message });
    }
  });

  // 3F. Clone an Existing Scene Revision MP4 into a New Scene File Key (proj_{p}_clip_{c}_v{r})
  app.post('/api/projects/clips/clone-file', async (req: Request, res: Response) => {
    try {
      await verifyAuthorizedStudioCaller(req);
      const { sourceFileKey, targetFileKey } = req.body as {
        sourceFileKey?: string;
        targetFileKey?: string;
      };
      if (!sourceFileKey || !SAFE_VIDEO_FILE_KEY_REGEX.test(sourceFileKey)) {
        res.status(400).json({ error: 'Invalid source video file key.' });
        return;
      }
      if (!targetFileKey || !SAFE_VIDEO_FILE_KEY_REGEX.test(targetFileKey)) {
        res.status(400).json({ error: 'Invalid target video file key.' });
        return;
      }

      const existing = resolveExistingVideoFile(sourceFileKey);
      if (!existing) {
        res.status(404).json({
          error: 'Source revision video file is not available on this server instance.',
        });
        return;
      }

      const ext = path.extname(existing.filePath) || '.mp4';
      const destPath = path.resolve(GENERATED_VIDEOS_DIR, `${targetFileKey}${ext}`);
      if (!destPath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
        res.status(400).json({ error: 'Invalid destination path.' });
        return;
      }

      fs.copyFileSync(existing.filePath, destPath);
      res.json({
        fileKey: targetFileKey,
        videoUrl: `/api/videos/stream/${targetFileKey}`,
      });
    } catch (err: unknown) {
      const { status, message } = formatGeminiRouteError(
        err,
        'Unable to copy revision video into new scene.'
      );
      res.status(status).json({ error: message });
    }
  });

  // 3G. Restore a Missing Scene Clip or Rendered Project Film from Google Drive into Server Cache
  app.post('/api/projects/restore-video', async (req: Request, res: Response) => {
    try {
      const caller = await verifyAuthorizedStudioCaller(req);
      const {
        fileKey,
        driveFileId,
        projectTitle,
        videoTitle,
        sceneNumber,
        sceneTitle,
        revision,
        isRenderedFilm,
        renderVersion,
      } = (req.body || {}) as {
        fileKey?: string;
        driveFileId?: string;
        projectTitle?: string;
        videoTitle?: string;
        sceneNumber?: number;
        sceneTitle?: string;
        revision?: number;
        isRenderedFilm?: boolean;
        renderVersion?: number;
      };

      const cleanKey = String(fileKey || '').trim();
      if (!cleanKey || !SAFE_VIDEO_FILE_KEY_REGEX.test(cleanKey)) {
        res.status(400).json({ error: 'Invalid video file key.' });
        return;
      }

      const local = resolveExistingVideoFile(cleanKey);
      if (local) {
        res.json({
          ok: true,
          videoUrl: `/api/videos/stream/${cleanKey}`,
          source: 'disk',
        });
        return;
      }

      const finalKeyMatch = cleanKey.match(/^proj_[0-9]+_final(?:_v([0-9]+))?$/);
      const inferredIsRenderedFilm = Boolean(isRenderedFilm) || Boolean(finalKeyMatch);
      const inferredRenderVersion =
        typeof renderVersion === 'number' && renderVersion > 0
          ? renderVersion
          : finalKeyMatch?.[1]
            ? Number.parseInt(finalKeyMatch[1], 10)
            : undefined;

      const restored = await restoreVideoFileFromGoogleDrive(req, caller, {
        fileKey: cleanKey,
        driveFileId: typeof driveFileId === 'string' ? driveFileId : undefined,
        projectTitle: typeof projectTitle === 'string' ? projectTitle : undefined,
        videoTitle: typeof videoTitle === 'string' ? videoTitle : undefined,
        sceneNumber: typeof sceneNumber === 'number' ? sceneNumber : undefined,
        sceneTitle: typeof sceneTitle === 'string' ? sceneTitle : undefined,
        revision: typeof revision === 'number' ? revision : undefined,
        isRenderedFilm: inferredIsRenderedFilm,
        renderVersion: inferredRenderVersion,
      });

      if (!restored) {
        res.status(404).json({ ok: false, error: 'Video not found in Google Drive.' });
        return;
      }

      res.json({
        ok: true,
        videoUrl: `/api/videos/stream/${cleanKey}`,
        driveFileId: restored.driveFileId,
        source: 'drive',
      });
    } catch (err: unknown) {
      const { status, message } = formatGeminiRouteError(
        err,
        'Unable to restore video from Google Drive.'
      );
      res.status(status).json({ error: message });
    }
  });

  // 4. Upload an Existing Heritage Video File (MP4 / WebM / MOV, up to 50MB)
  app.post(
    '/api/videos/upload',
    express.raw({
      type: ['video/mp4', 'video/webm', 'video/quicktime', 'application/octet-stream'],
      limit: '50mb',
    }),
    async (req: Request, res: Response) => {
      try {
        await verifyAuthorizedStudioCaller(req);
        const rawId = String(req.query.videoId || '');
        if (!/^vid_[0-9]+$/.test(rawId)) {
          res.status(400).json({ error: 'Invalid deterministic videoId.' });
          return;
        }

        const bodyBuf = req.body;
        if (!Buffer.isBuffer(bodyBuf) || bodyBuf.length < 16) {
          res.status(400).json({ error: 'Uploaded file is empty or unreadable.' });
          return;
        }

        // Magic-byte validation for MP4/MOV ('ftyp' at offset 4) or WebM (EBML header 0x1A45DFA3)
        const isMp4OrMov = bodyBuf.subarray(4, 8).toString('ascii') === 'ftyp';
        const isWebm =
          bodyBuf[0] === 0x1a &&
          bodyBuf[1] === 0x45 &&
          bodyBuf[2] === 0xdf &&
          bodyBuf[3] === 0xa3;

        if (!isMp4OrMov && !isWebm) {
          res.status(400).json({
            error: 'Unsupported file format. Please upload a valid MP4, MOV, or WebM video file.',
          });
          return;
        }

        const rawExt = isWebm ? '.webm' : '.mp4';
        const outputMp4Path = path.resolve(GENERATED_VIDEOS_DIR, `${rawId}.mp4`);
        const tempInputPath = path.resolve(
          GENERATED_VIDEOS_DIR,
          `upload_tmp_${rawId}_${Date.now()}${rawExt}`
        );
        if (
          !outputMp4Path.startsWith(GENERATED_VIDEOS_DIR + path.sep) ||
          !tempInputPath.startsWith(GENERATED_VIDEOS_DIR + path.sep)
        ) {
          res.status(400).json({ error: 'Invalid destination path.' });
          return;
        }

        // Clean any alternate extension for this videoId before writing
        const altWebmPath = path.resolve(GENERATED_VIDEOS_DIR, `${rawId}.webm`);
        if (altWebmPath.startsWith(GENERATED_VIDEOS_DIR + path.sep) && fs.existsSync(altWebmPath)) {
          fs.unlinkSync(altWebmPath);
        }

        fs.writeFileSync(tempInputPath, bodyBuf);
        try {
          // Normalize MOV/HEVC/WebM/MP4 to standard browser-safe H.264 (yuv420p) + AAC +faststart MP4
          await normalizeVideoToWebMp4(tempInputPath, outputMp4Path);
        } catch (normErr) {
          console.warn(
            'Upload FFmpeg normalization fell back to raw upload:',
            normErr instanceof Error ? normErr.message : normErr
          );
          const fallbackPath = path.resolve(GENERATED_VIDEOS_DIR, `${rawId}${rawExt}`);
          if (fallbackPath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
            fs.copyFileSync(tempInputPath, fallbackPath);
          }
        } finally {
          if (fs.existsSync(tempInputPath)) {
            try {
              fs.unlinkSync(tempInputPath);
            } catch {
              // Ignore temp cleanup errors
            }
          }
        }

        res.json({ videoUrl: `/api/videos/stream/${rawId}` });
      } catch (err: unknown) {
        const { status, message } = formatGeminiRouteError(err, 'Video upload failed.');
        res.status(status).json({ error: message });
      }
    }
  );

  // 4B. Rehydrate a Studio Video File on Server Disk from Browser Vault (After Container Restart)
  app.post(
    '/api/videos/rehydrate/:fileKey',
    express.raw({
      type: ['video/mp4', 'video/webm', 'application/octet-stream'],
      limit: '200mb',
    }),
    async (req: Request, res: Response) => {
      try {
        await verifyAuthorizedStudioCaller(req);
        const fileKey = String(req.params.fileKey || '').trim();
        if (!SAFE_VIDEO_FILE_KEY_REGEX.test(fileKey)) {
          res.status(400).json({ error: 'Invalid video fileKey.' });
          return;
        }

        const bodyBuf = req.body;
        if (!Buffer.isBuffer(bodyBuf) || bodyBuf.length < 16) {
          res.status(400).json({ error: 'Video payload is empty.' });
          return;
        }

        const isMp4 = bodyBuf.subarray(4, 8).toString('ascii') === 'ftyp';
        const isWebm =
          bodyBuf[0] === 0x1a &&
          bodyBuf[1] === 0x45 &&
          bodyBuf[2] === 0xdf &&
          bodyBuf[3] === 0xa3;
        if (!isMp4 && !isWebm) {
          res.status(400).json({ error: 'Invalid video binary signature.' });
          return;
        }

        const ext = isWebm ? '.webm' : '.mp4';
        const outputFilePath = path.resolve(GENERATED_VIDEOS_DIR, `${fileKey}${ext}`);
        if (!outputFilePath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
          res.status(400).json({ error: 'Invalid destination path.' });
          return;
        }

        fs.writeFileSync(outputFilePath, bodyBuf);
        res.json({ ok: true, videoUrl: `/api/videos/stream/${fileKey}` });
      } catch (err: unknown) {
        const { status, message } = formatGeminiRouteError(err, 'Video cache sync failed.');
        res.status(status).json({ error: message });
      }
    }
  );

  // 5. Delete Cached Video File After Authorized Firestore Deletion
  app.delete('/api/videos/file/:videoId', async (req: Request, res: Response) => {
    try {
      const caller = await verifyAuthorizedStudioCaller(req);
      const rawId = String(req.params.videoId || '');
      if (!/^vid_[0-9]+$/.test(rawId)) {
        res.status(400).json({ error: 'Invalid video identifier.' });
        return;
      }

      // Confirm caller is authorized by verifying the Firestore video doc is already deleted
      // (or belongs to the caller) before unlinking the cached file on disk.
      const dbId = firebaseConfig.firestoreDatabaseId || '(default)';
      const videoDocUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
        firebaseConfig.projectId
      )}/databases/${encodeURIComponent(
        dbId
      )}/documents/studios/hhh-main/videos/${encodeURIComponent(rawId)}`;
      const docCheck = await fetch(videoDocUrl, {
        headers: { Authorization: `Bearer ${caller.idToken}` },
      });
      if (docCheck.ok) {
        const docJson = (await docCheck.json()) as {
          fields?: { createdByUid?: { stringValue?: string } };
        };
        const ownerUid = docJson.fields?.createdByUid?.stringValue;
        if (!caller.isAdmin && ownerUid && ownerUid !== caller.uid) {
          res.status(403).json({ error: 'Only the video creator or a Core Admin can remove this file.' });
          return;
        }
      }

      const existingFile = resolveExistingVideoFile(rawId);
      if (existingFile) {
        fs.unlinkSync(existingFile.filePath);
      }
      res.json({ ok: true });
    } catch (err: unknown) {
      const { status, message } = formatGeminiRouteError(err, 'Unable to delete video file.');
      res.status(status).json({ error: message });
    }
  });

  // 5b. List Saved Past Revision Files for a Project Scene Clip
  app.get(
    '/api/projects/:projectId/clips/:clipId/revisions',
    async (req: Request, res: Response) => {
      try {
        await verifyAuthorizedStudioCaller(req);
        const projectId = String(req.params.projectId || '').trim();
        const clipId = String(req.params.clipId || '').trim();
        if (!/^proj_[0-9]+$/.test(projectId) || !/^clip_[0-9]+$/.test(clipId)) {
          res.status(400).json({ error: 'Invalid project or clip identifier.' });
          return;
        }

        const prefix = `${projectId}_${clipId}_v`;
        const revRegex = new RegExp(`^${projectId}_${clipId}_v([0-9]+)\\.(mp4|webm|mov)$`);
        const entriesByRev = new Map<
          number,
          { revision: number; fileKey: string; videoUrl: string; sizeBytes: number; updatedAtMs: number }
        >();

        if (fs.existsSync(GENERATED_VIDEOS_DIR)) {
          const files = fs.readdirSync(GENERATED_VIDEOS_DIR);
          for (const fname of files) {
            if (!fname.startsWith(prefix)) continue;
            const match = fname.match(revRegex);
            if (!match) continue;
            const revNum = Number.parseInt(match[1], 10);
            if (!Number.isFinite(revNum) || revNum < 1) continue;
            const fullPath = path.resolve(GENERATED_VIDEOS_DIR, fname);
            if (!fullPath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) continue;
            try {
              const st = fs.statSync(fullPath);
              if (!st.isFile() || st.size === 0) continue;
              const fileKey = `${projectId}_${clipId}_v${revNum}`;
              const prev = entriesByRev.get(revNum);
              if (!prev || st.mtimeMs > prev.updatedAtMs) {
                entriesByRev.set(revNum, {
                  revision: revNum,
                  fileKey,
                  videoUrl: `/api/videos/stream/${fileKey}`,
                  sizeBytes: st.size,
                  updatedAtMs: Math.round(st.mtimeMs),
                });
              }
            } catch {
              // Ignore transient file stat error
            }
          }
        }

        const revisions = Array.from(entriesByRev.values()).sort(
          (a, b) => b.revision - a.revision
        );
        res.json({ revisions });
      } catch (err: unknown) {
        const { status, message } = formatGeminiRouteError(
          err,
          'Unable to list scene clip revisions.'
        );
        res.status(status).json({ error: message });
      }
    }
  );

  const MAX_RANGE_STREAM_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MiB per 206 chunk (stays well under Cloud Run's 32 MiB response limit)

  function streamVideoFileWithRange(
    req: Request,
    res: Response,
    filePath: string,
    contentType: string
  ): void {
    const stat = fs.statSync(filePath);
    const fileSize = stat.size;

    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Length': fileSize,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=300',
      });
      res.end();
      return;
    }

    const range = req.headers.range;
    if (range) {
      const parts = range.replace(/bytes=/i, '').split('-');
      const start = parseInt(parts[0], 10);
      const requestedEnd = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
      if (
        !Number.isFinite(start) ||
        start < 0 ||
        start >= fileSize ||
        (parts[1] && (!Number.isFinite(requestedEnd) || requestedEnd < start))
      ) {
        res.status(416).header('Content-Range', `bytes */${fileSize}`).end();
        return;
      }

      const end = Math.min(
        Number.isFinite(requestedEnd) ? requestedEnd : fileSize - 1,
        start + MAX_RANGE_STREAM_CHUNK_BYTES - 1,
        fileSize - 1
      );
      const chunkSize = end - start + 1;
      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', () => {
        if (!res.headersSent) {
          res.status(500).end();
        } else {
          res.end();
        }
      });
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': contentType,
        'Cache-Control': 'private, max-age=300',
      });
      stream.pipe(res);
    } else {
      const stream = fs.createReadStream(filePath);
      stream.on('error', () => {
        if (!res.headersSent) {
          res.status(500).end();
        } else {
          res.end();
        }
      });
      res.writeHead(200, {
        'Content-Length': fileSize,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=300',
      });
      stream.pipe(res);
    }
  }

  // 6. Stream Generated, Clip, Assembled Project, or Uploaded Video with Byte-Range Support
  app.get('/api/videos/stream/:videoId', (req: Request, res: Response) => {
    const rawId = String(req.params.videoId || '');
    if (!SAFE_VIDEO_FILE_KEY_REGEX.test(rawId)) {
      res.status(400).send('Invalid video identifier.');
      return;
    }

    const found = resolveExistingVideoFile(rawId);
    if (!found) {
      res.status(404).send('Video file is no longer cached on this instance.');
      return;
    }

    streamVideoFileWithRange(req, res, found.filePath, found.contentType);
  });

  // =========================================================================
  // 7. Google Drive Permanent Video Storage Proxy (Client OAuth Token Only)
  // =========================================================================
  const DRIVE_STUDIO_FOLDER_NAME = 'Hindu Heritage Hall Studio Videos';
  const DRIVE_TARGET_ACCOUNT_EMAIL = 'hinduheritagehall@gmail.com';
  const SAFE_DRIVE_FILE_ID_REGEX = /^[a-zA-Z0-9_-]{10,120}$/;
  const verifiedDriveTokenCache = new Map<string, { email: string; verifiedAtMs: number }>();

  // Server-side Google Drive access token cache (strictly in server RAM: NEVER written to disk or sent to clients)
  let serverPermanentAccessToken: string | null = null;
  let serverPermanentTokenExpiresAtMs = 0;
  let adminSessionDriveToken: string | null = null;
  let adminSessionDriveExpiresAtMs = 0;
  const uploadedDriveReceiptsByFileKey = new Map<
    string,
    {
      fileId: string;
      fileName: string;
      webViewLink: string;
      previewUrl: string;
      folderId: string;
      folderUrl: string;
      rootFolderId: string;
      rootFolderUrl: string;
    }
  >();

  function cleanEnvSecret(raw: string | undefined, optionalKeyNames?: string | string[]): string {
    let val = (raw || '').trim();
    if (!val) return '';

    const keyList = Array.isArray(optionalKeyNames)
      ? optionalKeyNames
      : optionalKeyNames
        ? [optionalKeyNames]
        : [];

    // If someone pasted a whole JSON object into an individual secret field, extract the matching key
    if (val.includes('{') && val.includes('}') && keyList.length > 0) {
      const parsed = parseDriveCredentialsJson(val);
      for (const k of keyList) {
        if (parsed[k]) {
          val = parsed[k].trim();
          break;
        }
      }
    }

    // Strip leading key prefixes such as `GOOGLE_DRIVE_CLIENT_SECRET=` or `"client_secret":`
    for (const k of keyList) {
      const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const prefixRe = new RegExp(`^["'“”\`]?${escaped}["'“”\`]?\\s*[:=]\\s*`, 'i');
      if (prefixRe.test(val)) {
        val = val.replace(prefixRe, '').trim();
      }
    }

    // Strip trailing JSON commas and surrounding straight/curly quotes repeatedly
    for (let i = 0; i < 3; i += 1) {
      val = val.replace(/,+$/g, '').trim();
      val = val.replace(/^["'“”`]+|["'“”`]+$/g, '').trim();
    }
    // OAuth client IDs, client secrets, refresh tokens, and Drive folder IDs never contain whitespace
    return val.replace(/\s+/g, '');
  }

  function parseDriveCredentialsJson(raw: string): Record<string, string> {
    let text = raw.trim();
    if (!text) return {};
    // Strip outer quotes if someone pasted the JSON wrapped in quotes
    if (
      (text.startsWith('"') && text.endsWith('"')) ||
      (text.startsWith("'") && text.endsWith("'"))
    ) {
      try {
        const unwrapped = JSON.parse(text);
        if (typeof unwrapped === 'string') {
          text = unwrapped.trim();
        }
      } catch {
        text = text.slice(1, -1).trim();
      }
    }
    // Normalize curly quotes and remove trailing commas before closing braces
    const normalized = text
      .replace(/[“”]/g, '"')
      .replace(/,\s*([}\]])/g, '$1');
    try {
      const parsed = JSON.parse(normalized) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object') return {};
      const nested =
        (parsed.web as Record<string, unknown> | undefined) ||
        (parsed.installed as Record<string, unknown> | undefined) ||
        {};
      const pick = (...keys: string[]): string => {
        for (const k of keys) {
          const top = parsed[k];
          if (typeof top === 'string' && top.trim()) return top;
          const inner = nested[k];
          if (typeof inner === 'string' && inner.trim()) return inner;
        }
        return '';
      };
      return {
        GOOGLE_DRIVE_CLIENT_ID: pick('GOOGLE_DRIVE_CLIENT_ID', 'client_id', 'clientId'),
        GOOGLE_DRIVE_CLIENT_SECRET: pick(
          'GOOGLE_DRIVE_CLIENT_SECRET',
          'client_secret',
          'clientSecret'
        ),
        GOOGLE_DRIVE_REFRESH_TOKEN: pick(
          'GOOGLE_DRIVE_REFRESH_TOKEN',
          'refresh_token',
          'refreshToken'
        ),
        GOOGLE_DRIVE_FOLDER_ID: pick('GOOGLE_DRIVE_FOLDER_ID', 'folder_id', 'folderId'),
      };
    } catch {
      return {};
    }
  }

  interface ServerDriveCandidate {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
    folderId: string;
    source: 'json' | 'env';
  }

  function getServerPermanentDriveCandidates(): ServerDriveCandidate[] {
    const fromJson = parseDriveCredentialsJson(process.env.GOOGLE_DRIVE_CREDENTIALS_JSON || '');
    const envClientId = cleanEnvSecret(process.env.GOOGLE_DRIVE_CLIENT_ID, [
      'GOOGLE_DRIVE_CLIENT_ID',
      'client_id',
      'clientId',
    ]);
    const envClientSecret = cleanEnvSecret(process.env.GOOGLE_DRIVE_CLIENT_SECRET, [
      'GOOGLE_DRIVE_CLIENT_SECRET',
      'client_secret',
      'clientSecret',
    ]);
    const envRefreshToken = cleanEnvSecret(process.env.GOOGLE_DRIVE_REFRESH_TOKEN, [
      'GOOGLE_DRIVE_REFRESH_TOKEN',
      'refresh_token',
      'refreshToken',
    ]);
    const envFolderId = cleanEnvSecret(process.env.GOOGLE_DRIVE_FOLDER_ID, [
      'GOOGLE_DRIVE_FOLDER_ID',
      'folder_id',
      'folderId',
    ]);

    const jsonClientId = cleanEnvSecret(fromJson.GOOGLE_DRIVE_CLIENT_ID);
    const jsonClientSecret = cleanEnvSecret(fromJson.GOOGLE_DRIVE_CLIENT_SECRET);
    const jsonRefreshToken = cleanEnvSecret(fromJson.GOOGLE_DRIVE_REFRESH_TOKEN);
    const jsonFolderId = cleanEnvSecret(fromJson.GOOGLE_DRIVE_FOLDER_ID);

    const candidates: ServerDriveCandidate[] = [];
    // Prefer GOOGLE_DRIVE_CREDENTIALS_JSON first so pasting a fresh JSON bundle overrides stale individual env vars
    if (jsonClientId && jsonClientSecret && jsonRefreshToken) {
      candidates.push({
        clientId: jsonClientId,
        clientSecret: jsonClientSecret,
        refreshToken: jsonRefreshToken,
        folderId: envFolderId || jsonFolderId,
        source: 'json',
      });
    }
    if (envClientId && envClientSecret && envRefreshToken) {
      const sameAsJson =
        candidates.length > 0 &&
        candidates[0].clientId === envClientId &&
        candidates[0].clientSecret === envClientSecret &&
        candidates[0].refreshToken === envRefreshToken;
      if (!sameAsJson) {
        candidates.push({
          clientId: envClientId,
          clientSecret: envClientSecret,
          refreshToken: envRefreshToken,
          folderId: envFolderId || jsonFolderId,
          source: 'env',
        });
      }
    }
    return candidates;
  }

  function getServerPermanentDriveConfig(): {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
    folderId: string;
    source: 'json' | 'env' | 'none';
  } {
    const candidates = getServerPermanentDriveCandidates();
    if (candidates.length > 0) {
      return candidates[0];
    }
    const fromJson = parseDriveCredentialsJson(process.env.GOOGLE_DRIVE_CREDENTIALS_JSON || '');
    const envFolderId = cleanEnvSecret(process.env.GOOGLE_DRIVE_FOLDER_ID, [
      'GOOGLE_DRIVE_FOLDER_ID',
      'folder_id',
      'folderId',
    ]);
    const jsonFolderId = cleanEnvSecret(fromJson.GOOGLE_DRIVE_FOLDER_ID);
    return {
      clientId: '',
      clientSecret: '',
      refreshToken: '',
      folderId: envFolderId || jsonFolderId,
      source: 'none',
    };
  }

  function hasServerPermanentDriveConfig(): boolean {
    return getServerPermanentDriveCandidates().length > 0;
  }

  function describeSecretShapeSafely(secret: string): string {
    if (!secret) return 'empty';
    if (secret.startsWith('1//')) {
      return `starts with "1//" (${secret.length} chars, this looks like a Refresh Token, not a Client Secret)`;
    }
    if (secret.endsWith('.apps.googleusercontent.com')) {
      return `ends with ".apps.googleusercontent.com" (${secret.length} chars, this looks like a Client ID, not a Client Secret)`;
    }
    if (secret.startsWith('GOCSPX-')) {
      return `starts with "GOCSPX-", ${secret.length} chars`;
    }
    return `${secret.length} chars (does not start with "GOCSPX-")`;
  }

  function formatClientIdForDiagnostic(clientId: string): string {
    if (!clientId) return '(empty)';
    if (clientId.length <= 48) return clientId;
    return `${clientId.slice(0, 20)}...${clientId.slice(-28)}`;
  }

  async function refreshPermanentServerDriveToken(): Promise<string> {
    if (
      serverPermanentAccessToken &&
      Date.now() < serverPermanentTokenExpiresAtMs - 120_000
    ) {
      return serverPermanentAccessToken;
    }

    const candidates = getServerPermanentDriveCandidates();
    if (candidates.length === 0) {
      const err = new Error(
        'Server-side Google Drive refresh credentials are not configured.'
      ) as Error & { status?: number; code?: string };
      err.status = 401;
      err.code = 'DRIVE_NOT_CONFIGURED';
      throw err;
    }

    let lastFailureMessage =
      'Unable to refresh server Google Drive credentials. Verify your Drive Secrets.';

    for (const candidate of candidates) {
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: candidate.clientId,
          client_secret: candidate.clientSecret,
          refresh_token: candidate.refreshToken,
          grant_type: 'refresh_token',
        }).toString(),
      });

      const tokenJson = (await tokenRes.json().catch(() => ({}))) as {
        access_token?: string;
        expires_in?: number;
        error?: string;
        error_description?: string;
      };

      if (tokenRes.ok && tokenJson.access_token) {
        const expiresInSec =
          typeof tokenJson.expires_in === 'number' && tokenJson.expires_in > 120
            ? tokenJson.expires_in
            : 3500;
        serverPermanentAccessToken = tokenJson.access_token;
        serverPermanentTokenExpiresAtMs = Date.now() + expiresInSec * 1000;
        return serverPermanentAccessToken;
      }

      const rawReason = tokenJson.error_description || tokenJson.error || '';
      const isInvalidClient =
        tokenJson.error === 'invalid_client' ||
        /unauthorized|client secret|oauth client was not found/i.test(rawReason);
      const sourceLabel =
        candidate.source === 'json'
          ? 'GOOGLE_DRIVE_CREDENTIALS_JSON'
          : 'individual GOOGLE_DRIVE_* secrets';
      if (isInvalidClient) {
        const clientIdHint = formatClientIdForDiagnostic(candidate.clientId);
        const secretHint = describeSecretShapeSafely(candidate.clientSecret);
        lastFailureMessage = `Google rejected the OAuth client secret (${rawReason || 'invalid_client'}) for Client ID "${clientIdHint}" (secret format: ${secretHint}; loaded from ${sourceLabel}). In Google Cloud Console → APIs & Services → Credentials, open that exact Client ID, copy an Enabled Client Secret (or click + Add secret), and update GOOGLE_DRIVE_CLIENT_SECRET in Settings → Secrets. You can also click "Activate Drive Backup" as hinduheritagehall@gmail.com to back up immediately in the meantime.`;
      } else {
        lastFailureMessage =
          rawReason ||
          'Unable to refresh server Google Drive credentials. Verify GOOGLE_DRIVE_REFRESH_TOKEN in Secrets.';
      }
    }

    serverPermanentAccessToken = null;
    serverPermanentTokenExpiresAtMs = 0;
    const err = new Error(lastFailureMessage) as Error & { status?: number; code?: string };
    err.status = 502;
    err.code = 'DRIVE_REFRESH_FAILED';
    throw err;
  }

  function extractOptionalDriveHeaderToken(req?: Request): string | null {
    if (!req) return null;
    const raw = String(req.headers['x-google-drive-token'] || '').trim();
    if (!raw || raw.length < 16 || raw.length > 4096 || /\s/.test(raw)) {
      return null;
    }
    return raw;
  }

  async function resolveDriveAccessToken(
    req: Request | undefined,
    caller: VerifiedCaller | null
  ): Promise<{
    token: string;
    mode: 'server_permanent' | 'admin_session' | 'client';
  }> {
    let permanentErr: (Error & { status?: number; code?: string }) | null = null;

    // 1. Permanent server-side credentials (works 24/7 for ALL Studio users with zero sign-in)
    if (hasServerPermanentDriveConfig()) {
      try {
        const token = await refreshPermanentServerDriveToken();
        await verifyDriveTokenWriteScope(token);
        await verifyDriveTargetAccount(token);
        return { token, mode: 'server_permanent' };
      } catch (err: unknown) {
        permanentErr = err as Error & { status?: number; code?: string };
      }
    }

    // 2. If the Drive owner (hinduheritagehall@gmail.com) sent a fresh token, validate & activate it in server RAM
    //    so all other Studio team members automatically get Drive backup during this active session
    const headerToken = extractOptionalDriveHeaderToken(req);
    if (headerToken) {
      await verifyDriveTokenWriteScope(headerToken);
      await verifyDriveTargetAccount(headerToken);
      if (caller && caller.email.toLowerCase() === DRIVE_TARGET_ACCOUNT_EMAIL) {
        adminSessionDriveToken = headerToken;
        adminSessionDriveExpiresAtMs = Date.now() + 50 * 60 * 1000;
        return { token: headerToken, mode: 'admin_session' };
      }
      return { token: headerToken, mode: 'client' };
    }

    // 3. Active server-memory session previously authorized by hinduheritagehall@gmail.com
    if (adminSessionDriveToken && Date.now() < adminSessionDriveExpiresAtMs - 30_000) {
      return { token: adminSessionDriveToken, mode: 'admin_session' };
    }

    if (permanentErr) {
      throw permanentErr;
    }

    const err = new Error(
      `Google Drive backup is not active yet. Sign in as ${DRIVE_TARGET_ACCOUNT_EMAIL} once or configure GOOGLE_DRIVE_REFRESH_TOKEN in Secrets for permanent automatic backup.`
    ) as Error & { status?: number; code?: string };
    err.status = 401;
    err.code = 'DRIVE_TOKEN_EXPIRED';
    throw err;
  }

  let cachedStudioRootFolder: { id: string; url: string; name: string; isConfiguredFolderId: boolean } | null = null;
  let lastDriveBackupError = '';
  let lastDriveBackupInfo: { fileName: string; webViewLink: string; uploadedAtIso: string } | null =
    null;

  async function resolveStudioRootFolder(
    driveToken: string
  ): Promise<{ id: string; url: string; name: string; isConfiguredFolderId: boolean }> {
    const configuredFolderId = getServerPermanentDriveConfig().folderId;
    if (configuredFolderId && SAFE_DRIVE_FILE_ID_REGEX.test(configuredFolderId)) {
      if (cachedStudioRootFolder && cachedStudioRootFolder.id === configuredFolderId) {
        return cachedStudioRootFolder;
      }
      // Verify the Drive token can actually access AND upload into this exact folder ID
      const checkRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          configuredFolderId
        )}?fields=id,name,mimeType,trashed,capabilities(canAddChildren)&supportsAllDrives=true`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${driveToken}`,
          },
        }
      );
      if (!checkRes.ok) {
        if (checkRes.status === 404) {
          const err = new Error(
            `Google Drive cannot access folder ID "${configuredFolderId}" (404 Not Found). If your refresh token uses the narrow "drive.file" scope, it cannot see pre-existing folders. Either generate a refresh token with the full "https://www.googleapis.com/auth/drive" scope, or leave GOOGLE_DRIVE_FOLDER_ID blank so Studio creates its own folder automatically.`
          ) as Error & { status?: number; code?: string };
          err.status = 502;
          err.code = 'DRIVE_FOLDER_NOT_ACCESSIBLE';
          throw err;
        }
        await parseDriveError(
          checkRes,
          `Unable to access configured Google Drive folder (${configuredFolderId}).`
        );
      }
      const folderMeta = (await checkRes.json()) as {
        id?: string;
        name?: string;
        mimeType?: string;
        trashed?: boolean;
        capabilities?: { canAddChildren?: boolean };
      };
      if (folderMeta.trashed) {
        const err = new Error(
          `The configured Google Drive folder (${configuredFolderId}) is in Trash. Restore it or update GOOGLE_DRIVE_FOLDER_ID.`
        ) as Error & { status?: number };
        err.status = 400;
        throw err;
      }
      if (folderMeta.mimeType !== 'application/vnd.google-apps.folder') {
        const err = new Error(
          `GOOGLE_DRIVE_FOLDER_ID (${configuredFolderId}) is not a Google Drive folder.`
        ) as Error & { status?: number };
        err.status = 400;
        throw err;
      }
      if (folderMeta.capabilities && folderMeta.capabilities.canAddChildren === false) {
        const err = new Error(
          `${DRIVE_TARGET_ACCOUNT_EMAIL} only has view-only access to Google Drive folder "${
            folderMeta.name || configuredFolderId
          }" (${configuredFolderId}) and cannot upload videos into it. Share that folder with ${DRIVE_TARGET_ACCOUNT_EMAIL} as "Editor", or leave GOOGLE_DRIVE_FOLDER_ID blank.`
        ) as Error & { status?: number; code?: string };
        err.status = 502;
        err.code = 'DRIVE_FOLDER_READ_ONLY';
        throw err;
      }
      const verifiedFolder = {
        id: folderMeta.id || configuredFolderId,
        url: `https://drive.google.com/drive/folders/${folderMeta.id || configuredFolderId}`,
        name: folderMeta.name || DRIVE_STUDIO_FOLDER_NAME,
        isConfiguredFolderId: true,
      };
      cachedStudioRootFolder = verifiedFolder;
      return verifiedFolder;
    }

    if (cachedStudioRootFolder && !cachedStudioRootFolder.isConfiguredFolderId) {
      return cachedStudioRootFolder;
    }
    const ensured = await ensureGoogleDriveFolder(driveToken, DRIVE_STUDIO_FOLDER_NAME);
    const autoFolder = {
      ...ensured,
      name: DRIVE_STUDIO_FOLDER_NAME,
      isConfiguredFolderId: false,
    };
    cachedStudioRootFolder = autoFolder;
    return autoFolder;
  }

  async function verifyDriveTargetAccount(driveToken: string): Promise<string> {
    const tokenHash = crypto.createHash('sha256').update(driveToken).digest('hex');
    const cached = verifiedDriveTokenCache.get(tokenHash);
    if (cached && Date.now() - cached.verifiedAtMs < 15 * 60 * 1000) {
      return cached.email;
    }

    const aboutRes = await fetch(
      'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)',
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${driveToken}`,
        },
      }
    );
    if (!aboutRes.ok) {
      if (aboutRes.status === 401) {
        if (driveToken === adminSessionDriveToken) {
          adminSessionDriveToken = null;
          adminSessionDriveExpiresAtMs = 0;
        }
        if (driveToken === serverPermanentAccessToken) {
          serverPermanentAccessToken = null;
          serverPermanentTokenExpiresAtMs = 0;
        }
      }
      await parseDriveError(aboutRes, 'Unable to verify Google Drive account.');
    }

    const aboutData = (await aboutRes.json()) as {
      user?: { emailAddress?: string };
    };
    const email = (aboutData?.user?.emailAddress || '').trim().toLowerCase();
    if (email && email !== DRIVE_TARGET_ACCOUNT_EMAIL) {
      const err = new Error(
        `Google Drive backups must be saved to ${DRIVE_TARGET_ACCOUNT_EMAIL} (currently connected as ${email}). Please reconnect with ${DRIVE_TARGET_ACCOUNT_EMAIL}.`
      ) as Error & { status?: number; code?: string };
      err.status = 403;
      err.code = 'WRONG_DRIVE_ACCOUNT';
      throw err;
    }

    const verifiedEmail = email || DRIVE_TARGET_ACCOUNT_EMAIL;
    verifiedDriveTokenCache.set(tokenHash, {
      email: verifiedEmail,
      verifiedAtMs: Date.now(),
    });
    if (verifiedDriveTokenCache.size > 100) {
      const oldestKey = verifiedDriveTokenCache.keys().next().value;
      if (oldestKey) verifiedDriveTokenCache.delete(oldestKey);
    }
    return verifiedEmail;
  }

  function escapeDriveQueryValue(val: string): string {
    return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  }

  function sanitizeDriveLabel(val: string, maxLen: number, fallback: string): string {
    const cleaned = val
      .replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLen);
    return cleaned || fallback;
  }

  const verifiedDriveScopeCache = new Map<string, { scope: string; checkedAtMs: number }>();

  async function verifyDriveTokenWriteScope(driveToken: string): Promise<void> {
    const tokenHash = crypto.createHash('sha256').update(driveToken).digest('hex');
    const cached = verifiedDriveScopeCache.get(tokenHash);
    let scopeStr = '';
    if (cached && Date.now() - cached.checkedAtMs < 15 * 60 * 1000) {
      scopeStr = cached.scope;
    } else {
      try {
        const infoRes = await fetch('https://oauth2.googleapis.com/tokeninfo', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ access_token: driveToken }).toString(),
        });
        if (infoRes.ok) {
          const infoJson = (await infoRes.json().catch(() => ({}))) as { scope?: string };
          scopeStr = String(infoJson.scope || '').trim();
          verifiedDriveScopeCache.set(tokenHash, { scope: scopeStr, checkedAtMs: Date.now() });
          if (verifiedDriveScopeCache.size > 100) {
            const oldestKey = verifiedDriveScopeCache.keys().next().value;
            if (oldestKey) verifiedDriveScopeCache.delete(oldestKey);
          }
        }
      } catch {
        // Non-blocking if tokeninfo is transiently unreachable
        return;
      }
    }

    if (!scopeStr) return;
    const scopes = scopeStr.split(/\s+/).filter(Boolean);
    const hasFullDrive = scopes.includes('https://www.googleapis.com/auth/drive');
    const hasDriveFile = scopes.includes('https://www.googleapis.com/auth/drive.file');
    if (!hasFullDrive && !hasDriveFile) {
      const err = new Error(
        `Your Google Drive token only has read-only or non-upload scopes (${scopeStr}) and cannot upload videos. Regenerate GOOGLE_DRIVE_REFRESH_TOKEN with the full "https://www.googleapis.com/auth/drive" scope.`
      ) as Error & { status?: number; code?: string };
      err.status = 502;
      err.code = 'DRIVE_INSUFFICIENT_SCOPE';
      throw err;
    }
  }

  async function parseDriveError(res: globalThis.Response, fallback: string): Promise<never> {
    const text = await res.text().catch(() => '');
    let detail = fallback;
    let reasonCode = '';
    try {
      const parsed = JSON.parse(text) as {
        error?: {
          message?: string;
          status?: string;
          errors?: Array<{ reason?: string; message?: string }>;
        };
        error_description?: string;
      };
      reasonCode = parsed?.error?.errors?.[0]?.reason || parsed?.error?.status || '';
      if (parsed?.error?.message) {
        detail = parsed.error.message;
      } else if (parsed?.error_description) {
        detail = parsed.error_description;
      }
    } catch {
      if (text.trim().length > 0) {
        detail = text.trim().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 220);
      }
    }

    const combined = `${reasonCode} ${detail}`.toLowerCase();
    if (res.status === 403) {
      if (
        combined.includes('accessnotconfigured') ||
        combined.includes('has not been used in project') ||
        combined.includes('it is disabled')
      ) {
        detail = `Google Drive API is not enabled on your Google Cloud project (${detail}). Open Google Cloud Console → APIs & Services → Library, enable "Google Drive API", wait 1 minute, and retry.`;
      } else if (
        combined.includes('insufficientpermissions') ||
        combined.includes('insufficient authentication scopes') ||
        combined.includes('access_token_scope_insufficient')
      ) {
        detail = `Google Drive rejected the upload due to missing write permissions (${detail}). Regenerate GOOGLE_DRIVE_REFRESH_TOKEN with the full "https://www.googleapis.com/auth/drive" scope (not drive.readonly).`;
      } else if (
        combined.includes('storagequotaexceeded') ||
        combined.includes('quota')
      ) {
        detail = `Google Drive storage/quota limit reached (${detail}).`;
      } else if (
        combined.includes('cannotaddparent') ||
        combined.includes('insufficientfilepermissions') ||
        combined.includes('not have sufficient permissions') ||
        combined.includes('forbidden')
      ) {
        detail = `Google Drive denied upload to that folder (${detail}). Confirm ${DRIVE_TARGET_ACCOUNT_EMAIL} has "Editor" access to GOOGLE_DRIVE_FOLDER_ID, or leave GOOGLE_DRIVE_FOLDER_ID blank.`;
      } else {
        detail = `Google Drive returned 403 Forbidden: ${detail}`;
      }
    }

    const err = new Error(detail) as Error & { status?: number; code?: string };
    // Return 502 (not 403) for upstream Google Drive API 403s so reverse proxies never strip our JSON error body
    err.status = res.status === 401 ? 401 : 502;
    if (res.status === 401) {
      err.code = 'DRIVE_TOKEN_EXPIRED';
    } else if (res.status === 403) {
      err.code = 'DRIVE_API_FORBIDDEN';
    }
    throw err;
  }

  const driveFolderEnsureInFlight = new Map<string, Promise<{ id: string; url: string }>>();
  const driveFolderIdCache = new Map<string, { id: string; url: string; cachedAtMs: number }>();

  async function ensureGoogleDriveFolder(
    driveToken: string,
    folderName: string,
    parentFolderId?: string
  ): Promise<{ id: string; url: string }> {
    const safeName = sanitizeDriveLabel(folderName, 100, DRIVE_STUDIO_FOLDER_NAME);
    const cacheKey = `${parentFolderId || 'root'}::${safeName.toLowerCase()}`;
    const cached = driveFolderIdCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAtMs < 5 * 60 * 1000) {
      return { id: cached.id, url: cached.url };
    }
    const existingPromise = driveFolderEnsureInFlight.get(cacheKey);
    if (existingPromise) {
      return existingPromise;
    }

    const work = (async (): Promise<{ id: string; url: string }> => {
      const parentClause = parentFolderId
        ? ` and '${escapeDriveQueryValue(parentFolderId)}' in parents`
        : '';
      const query = `name = '${escapeDriveQueryValue(
        safeName
      )}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false${parentClause}`;

      const listUrl = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(
        query
      )}&fields=files(id,name)&pageSize=5&spaces=drive&supportsAllDrives=true&includeItemsFromAllDrives=true`;

      const listRes = await fetch(listUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${driveToken}`,
        },
      });
      if (!listRes.ok) {
        await parseDriveError(listRes, 'Unable to query Google Drive folder.');
      }

      const listData = (await listRes.json()) as {
        files?: Array<{ id?: string; name?: string }>;
      };
      const existingId = listData.files?.[0]?.id;
      if (existingId && SAFE_DRIVE_FILE_ID_REGEX.test(existingId)) {
        const result = {
          id: existingId,
          url: `https://drive.google.com/drive/folders/${existingId}`,
        };
        driveFolderIdCache.set(cacheKey, { ...result, cachedAtMs: Date.now() });
        return result;
      }

      const createBody: Record<string, unknown> = {
        name: safeName,
        mimeType: 'application/vnd.google-apps.folder',
      };
      if (parentFolderId && SAFE_DRIVE_FILE_ID_REGEX.test(parentFolderId)) {
        createBody.parents = [parentFolderId];
      }

      const createRes = await fetch(
        'https://www.googleapis.com/drive/v3/files?fields=id,name&supportsAllDrives=true',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${driveToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(createBody),
        }
      );
      if (!createRes.ok) {
        await parseDriveError(createRes, 'Unable to create Google Drive folder.');
      }

      const created = (await createRes.json()) as { id?: string };
      if (!created.id || !SAFE_DRIVE_FILE_ID_REGEX.test(created.id)) {
        throw new Error('Google Drive did not return a valid folder ID.');
      }
      const result = {
        id: created.id,
        url: `https://drive.google.com/drive/folders/${created.id}`,
      };
      driveFolderIdCache.set(cacheKey, { ...result, cachedAtMs: Date.now() });
      if (driveFolderIdCache.size > 400) {
        const oldestKey = driveFolderIdCache.keys().next().value;
        if (oldestKey) driveFolderIdCache.delete(oldestKey);
      }
      return result;
    })();

    driveFolderEnsureInFlight.set(cacheKey, work);
    try {
      return await work;
    } finally {
      driveFolderEnsureInFlight.delete(cacheKey);
    }
  }

  function normalizeDriveFolderPathInput(
    folderPath?: unknown,
    subfolderName?: unknown
  ): string[] {
    const rawSegments: string[] = [];
    if (Array.isArray(folderPath)) {
      for (const seg of folderPath) {
        if (typeof seg === 'string' && seg.trim().length > 0) {
          rawSegments.push(seg.trim());
        }
      }
    } else if (typeof subfolderName === 'string' && subfolderName.trim().length > 0) {
      rawSegments.push(subfolderName.trim());
    }
    const cleaned: string[] = [];
    for (const seg of rawSegments.slice(0, 5)) {
      const safe = sanitizeDriveLabel(seg, 100, '');
      if (safe) cleaned.push(safe);
    }
    return cleaned;
  }

  async function ensureGoogleDriveFolderPath(
    driveToken: string,
    rootFolder: { id: string; url: string },
    segments: string[]
  ): Promise<{ id: string; url: string }> {
    let current: { id: string; url: string } = { id: rootFolder.id, url: rootFolder.url };
    for (const seg of segments) {
      const safe = sanitizeDriveLabel(seg, 100, '');
      if (!safe) continue;
      current = await ensureGoogleDriveFolder(driveToken, safe, current.id);
    }
    return current;
  }

  async function moveGoogleDriveFileToFolder(
    driveToken: string,
    fileId: string,
    targetFolderId: string
  ): Promise<'moved' | 'already_sorted' | 'skipped'> {
    if (!SAFE_DRIVE_FILE_ID_REGEX.test(fileId) || !SAFE_DRIVE_FILE_ID_REGEX.test(targetFolderId)) {
      return 'skipped';
    }
    const metaRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
        fileId
      )}?fields=id,name,parents,trashed,mimeType&supportsAllDrives=true`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${driveToken}` },
      }
    );
    if (!metaRes.ok) {
      if (metaRes.status === 404 || metaRes.status === 403) {
        return 'skipped';
      }
      await parseDriveError(metaRes, 'Unable to read Google Drive file metadata.');
    }
    const meta = (await metaRes.json()) as {
      id?: string;
      parents?: string[];
      trashed?: boolean;
      mimeType?: string;
    };
    if (meta.trashed || meta.mimeType === 'application/vnd.google-apps.folder') {
      return 'skipped';
    }
    const currentParents = Array.isArray(meta.parents) ? meta.parents.filter(Boolean) : [];
    if (currentParents.length === 1 && currentParents[0] === targetFolderId) {
      return 'already_sorted';
    }
    const removeParents = currentParents.filter((p) => p !== targetFolderId);
    const params = new URLSearchParams({
      addParents: targetFolderId,
      supportsAllDrives: 'true',
      fields: 'id,parents',
    });
    if (removeParents.length > 0) {
      params.set('removeParents', removeParents.join(','));
    }
    const patchRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?${params.toString()}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${driveToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      }
    );
    if (!patchRes.ok) {
      if (patchRes.status === 404 || patchRes.status === 403) {
        return 'skipped';
      }
      await parseDriveError(patchRes, 'Unable to move Google Drive file into folder.');
    }
    return 'moved';
  }

  async function listDirectChildrenInDriveFolder(
    driveToken: string,
    parentFolderId: string
  ): Promise<
    Array<{
      id: string;
      name: string;
      mimeType: string;
      description: string;
      parents: string[];
    }>
  > {
    const out: Array<{
      id: string;
      name: string;
      mimeType: string;
      description: string;
      parents: string[];
    }> = [];
    let pageToken = '';
    for (let page = 0; page < 5; page++) {
      const q = `'${escapeDriveQueryValue(parentFolderId)}' in parents and trashed = false`;
      const url = new URL('https://www.googleapis.com/drive/v3/files');
      url.searchParams.set('q', q);
      url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,description,parents)');
      url.searchParams.set('pageSize', '100');
      url.searchParams.set('spaces', 'drive');
      url.searchParams.set('supportsAllDrives', 'true');
      url.searchParams.set('includeItemsFromAllDrives', 'true');
      if (pageToken) url.searchParams.set('pageToken', pageToken);

      const listRes = await fetch(url.toString(), {
        method: 'GET',
        headers: { Authorization: `Bearer ${driveToken}` },
      });
      if (!listRes.ok) break;
      const data = (await listRes.json()) as {
        nextPageToken?: string;
        files?: Array<{
          id?: string;
          name?: string;
          mimeType?: string;
          description?: string;
          parents?: string[];
        }>;
      };
      for (const f of data.files || []) {
        if (f.id && SAFE_DRIVE_FILE_ID_REGEX.test(f.id)) {
          out.push({
            id: f.id,
            name: String(f.name || ''),
            mimeType: String(f.mimeType || ''),
            description: String(f.description || ''),
            parents: Array.isArray(f.parents) ? f.parents.filter(Boolean) : [],
          });
        }
      }
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    }
    return out;
  }

  async function restoreVideoFileFromGoogleDrive(
    req: Request,
    caller: VerifiedCaller,
    opts: {
      fileKey: string;
      driveFileId?: string;
      projectTitle?: string;
      videoTitle?: string;
      sceneNumber?: number;
      sceneTitle?: string;
      revision?: number;
      isRenderedFilm?: boolean;
      renderVersion?: number;
    }
  ): Promise<{ filePath: string; contentType: string; driveFileId: string } | null> {
    const cleanFileKey = String(opts.fileKey || '').trim();
    if (!SAFE_VIDEO_FILE_KEY_REGEX.test(cleanFileKey)) {
      return null;
    }

    let driveToken = '';
    try {
      const resolved = await resolveDriveAccessToken(req, caller);
      driveToken = resolved.token;
    } catch {
      return null;
    }
    if (!driveToken) return null;

    const downloadDriveFileToCache = async (
      candidateFileId: string
    ): Promise<{ filePath: string; contentType: string; driveFileId: string } | null> => {
      const cleanId = String(candidateFileId || '').trim();
      if (!SAFE_DRIVE_FILE_ID_REGEX.test(cleanId)) return null;
      try {
        const dlRes = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cleanId)}?alt=media&supportsAllDrives=true`,
          {
            method: 'GET',
            headers: { Authorization: `Bearer ${driveToken}` },
          }
        );
        if (!dlRes.ok) return null;
        const arrBuf = await dlRes.arrayBuffer();
        const buf = Buffer.from(arrBuf);
        if (buf.length < 512) return null;
        const isMp4 = buf.length >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp';
        const isWebm =
          buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
        if (!isMp4 && !isWebm) return null;
        const ext = isWebm ? '.webm' : '.mp4';
        const outPath = path.resolve(GENERATED_VIDEOS_DIR, `${cleanFileKey}${ext}`);
        if (!outPath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) return null;
        fs.writeFileSync(outPath, buf);
        return {
          filePath: outPath,
          contentType: isWebm ? 'video/webm' : 'video/mp4',
          driveFileId: cleanId,
        };
      } catch {
        return null;
      }
    };

    // Path 1: Direct Drive file ID (fastest)
    if (opts.driveFileId && SAFE_DRIVE_FILE_ID_REGEX.test(opts.driveFileId.trim())) {
      const direct = await downloadDriveFileToCache(opts.driveFileId.trim());
      if (direct) return direct;
    }

    const norm = (s: string) =>
      String(s || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
    const significantWords = (s: string) =>
      norm(s)
        .split(' ')
        .filter((w) => w.length >= 4 && !['video', 'intro', 'scene', 'clip', 'full', 'final'].includes(w));
    const isVideoEntry = (entry: { mimeType: string; name: string }) =>
      entry.mimeType !== 'application/vnd.google-apps.folder' &&
      (entry.mimeType.startsWith('video/') || /\.(mp4|webm|mov)$/i.test(entry.name));

    const effectiveTitle = (opts.projectTitle || opts.videoTitle || '').trim();
    const titleKeywords = significantWords(effectiveTitle);
    const isSavedArchiveVideo = /^vid_[0-9]+$/.test(cleanFileKey);

    const scoreCandidate = (
      entry: { name: string; description: string },
      inMatchedFolder: boolean
    ): number => {
      const lowerName = entry.name.toLowerCase();
      const lowerDesc = entry.description.toLowerCase();
      const combined = `${lowerName} ${lowerDesc}`;
      const normCombined = norm(combined);
      let score = inMatchedFolder ? 20 : 0;

      if (combined.includes(cleanFileKey.toLowerCase())) {
        score += 120;
      }

      const projNorm = norm(opts.projectTitle || '');
      const videoNorm = norm(opts.videoTitle || '');
      const matchesTitle =
        (projNorm.length >= 3 && normCombined.includes(projNorm)) ||
        (videoNorm.length >= 3 && normCombined.includes(videoNorm));

      const matchedKeywords = titleKeywords.filter((w) => normCombined.includes(w));
      if (titleKeywords.length > 0 && matchedKeywords.length > 0) {
        score += Math.min(45, Math.round((matchedKeywords.length / titleKeywords.length) * 45));
      }

      if (opts.isRenderedFilm) {
        const ver = Number(opts.renderVersion) || 0;
        if (ver > 0 && (lowerName.includes(`full_v${ver}`) || lowerName.includes(`_v${ver}.`) || lowerName.includes(`_v${ver}_`))) {
          score += 90;
        }
        if (
          lowerName.includes('full_v') ||
          lowerDesc.includes('assembled film') ||
          lowerDesc.includes('final introduction video') ||
          lowerDesc.includes('published heritage hall film')
        ) {
          score += 55;
        }
        if (matchesTitle) {
          score += 40;
        }
        return score;
      }

      if (isSavedArchiveVideo) {
        if (matchesTitle) {
          score += 60;
        }
        if (lowerName.includes('full_v') || lowerDesc.includes('published heritage hall film')) {
          score += 25;
        }
        return score;
      }

      const rev = Number(opts.revision) || 0;
      if (rev > 0) {
        const revPatterns = [
          `rev${rev}`,
          `rev ${rev}`,
          `_v${rev}.`,
          `_v${rev}_`,
          `revision ${rev}`,
        ];
        if (revPatterns.some((p) => combined.includes(p))) {
          score += 75;
        }
      }

      const sceneNorm = norm(opts.sceneTitle || '');
      if (sceneNorm && normCombined.includes(sceneNorm)) {
        score += 45;
      }

      const sceneNum = Number(opts.sceneNumber) || 0;
      if (sceneNum > 0 && (combined.includes(`scene ${sceneNum}`) || combined.includes(`scene_${sceneNum}`))) {
        score += 25;
      }

      if (projNorm && normCombined.includes(projNorm)) {
        score += 15;
      }

      return score;
    };

    // Path 2: Automatic folder discovery inside Studio Root -> Introduction Videos / Saved Videos / Avatar Loops
    try {
      const rootFolder = await resolveStudioRootFolder(driveToken);
      const rootChildren = await listDirectChildrenInDriveFolder(driveToken, rootFolder.id);
      const introFolder = rootChildren.find(
        (c) =>
          c.mimeType === 'application/vnd.google-apps.folder' &&
          norm(c.name) === 'introduction videos'
      );

      const candidates: Array<{ id: string; score: number }> = [];
      const projNorm = norm(opts.projectTitle || opts.videoTitle || '');

      if (introFolder) {
        const introChildren = await listDirectChildrenInDriveFolder(driveToken, introFolder.id);
        const projectFolders = introChildren.filter(
          (c) => c.mimeType === 'application/vnd.google-apps.folder'
        );
        const matchedProjectFolder = projNorm
          ? projectFolders.find((c) => {
              const cn = norm(c.name);
              return (
                cn === projNorm ||
                cn.includes(projNorm) ||
                projNorm.includes(cn) ||
                (titleKeywords.length > 0 && titleKeywords.every((w) => cn.includes(w)))
              );
            })
          : undefined;

        const foldersToScan = matchedProjectFolder
          ? [matchedProjectFolder]
          : opts.isRenderedFilm || isSavedArchiveVideo
            ? projectFolders.slice(0, 12)
            : [];

        for (const projectFolder of foldersToScan) {
          const projChildren = await listDirectChildrenInDriveFolder(driveToken, projectFolder.id);
          const isMatchedProj = Boolean(matchedProjectFolder && projectFolder.id === matchedProjectFolder.id);

          if (opts.isRenderedFilm || isSavedArchiveVideo) {
            for (const f of projChildren) {
              if (!isVideoEntry(f)) continue;
              const s = scoreCandidate(f, isMatchedProj);
              if (isMatchedProj || s >= 55) {
                candidates.push({ id: f.id, score: s });
              }
            }
          } else {
            const sceneNum = Number(opts.sceneNumber) || 0;
            const sceneNorm = norm(opts.sceneTitle || '');
            const sceneFolders = projChildren.filter(
              (c) => c.mimeType === 'application/vnd.google-apps.folder'
            );
            const matchedSceneFolder =
              sceneFolders.find((sf) => {
                const sfNorm = norm(sf.name);
                if (sceneNorm && sfNorm.includes(sceneNorm)) return true;
                if (sceneNum > 0 && sfNorm.startsWith(`scene ${sceneNum}`)) return true;
                return false;
              }) || null;

            if (matchedSceneFolder) {
              const sceneFiles = await listDirectChildrenInDriveFolder(
                driveToken,
                matchedSceneFolder.id
              );
              for (const f of sceneFiles) {
                if (!isVideoEntry(f)) continue;
                candidates.push({ id: f.id, score: scoreCandidate(f, true) });
              }
            }

            // Also check videos directly in project folder (legacy uploads before scene subfolders)
            for (const f of projChildren) {
              if (!isVideoEntry(f)) continue;
              const s = scoreCandidate(f, false);
              if (s >= 45) {
                candidates.push({ id: f.id, score: s });
              }
            }
          }
        }
      }

      // Check Saved Videos / Avatar Loops / Character folders for archive videos
      if (isSavedArchiveVideo) {
        const archiveFolders = rootChildren.filter(
          (c) =>
            c.mimeType === 'application/vnd.google-apps.folder' &&
            norm(c.name) !== 'introduction videos'
        );
        for (const folder of archiveFolders.slice(0, 8)) {
          const children = await listDirectChildrenInDriveFolder(driveToken, folder.id);
          for (const f of children) {
            if (!isVideoEntry(f)) continue;
            const s = scoreCandidate(f, false);
            if (s >= 55) {
              candidates.push({ id: f.id, score: s });
            }
          }
        }
      }

      // Also check legacy flat files directly in Studio root folder
      for (const f of rootChildren) {
        if (!isVideoEntry(f)) continue;
        const s = scoreCandidate(f, false);
        if (s >= 55) {
          candidates.push({ id: f.id, score: s });
        }
      }

      candidates.sort((a, b) => b.score - a.score);
      for (const cand of candidates.slice(0, 3)) {
        const downloaded = await downloadDriveFileToCache(cand.id);
        if (downloaded) return downloaded;
      }
    } catch {
      // Fall through to Drive search fallback
    }

    // Path 3: Direct Google Drive search query fallback (catches files in legacy or renamed folders)
    try {
      const termSet = new Set<string>();
      termSet.add(cleanFileKey);
      const safeSceneSearch = sanitizeDriveLabel(opts.sceneTitle || '', 40, '');
      if (!opts.isRenderedFilm && safeSceneSearch.length >= 4) {
        termSet.add(safeSceneSearch);
      }
      const safeProjSearch = sanitizeDriveLabel(opts.projectTitle || '', 45, '');
      if (safeProjSearch.length >= 4) {
        termSet.add(safeProjSearch);
      }
      const safeVideoSearch = sanitizeDriveLabel(opts.videoTitle || '', 45, '');
      if (safeVideoSearch.length >= 4) {
        termSet.add(safeVideoSearch);
      }
      const ver = Number(opts.renderVersion) || 0;
      if (opts.isRenderedFilm && ver > 0) {
        termSet.add(`full_v${ver}`);
      }
      if (titleKeywords[0] && titleKeywords[0].length >= 5) {
        termSet.add(titleKeywords[0]);
      }

      const minScoreThreshold = opts.isRenderedFilm || isSavedArchiveVideo ? 35 : 45;

      for (const term of Array.from(termSet)) {
        const q = `trashed = false and mimeType contains 'video/' and name contains '${escapeDriveQueryValue(term)}'`;
        const searchUrl = new URL('https://www.googleapis.com/drive/v3/files');
        searchUrl.searchParams.set('q', q);
        searchUrl.searchParams.set('fields', 'files(id,name,mimeType,description)');
        searchUrl.searchParams.set('orderBy', 'modifiedTime desc');
        searchUrl.searchParams.set('pageSize', '15');
        searchUrl.searchParams.set('spaces', 'drive');
        searchUrl.searchParams.set('supportsAllDrives', 'true');
        searchUrl.searchParams.set('includeItemsFromAllDrives', 'true');

        const searchRes = await fetch(searchUrl.toString(), {
          method: 'GET',
          headers: { Authorization: `Bearer ${driveToken}` },
        });
        if (!searchRes.ok) continue;
        const data = (await searchRes.json()) as {
          files?: Array<{ id?: string; name?: string; mimeType?: string; description?: string }>;
        };
        const scored = (data.files || [])
          .filter((f) => f.id && SAFE_DRIVE_FILE_ID_REGEX.test(f.id))
          .map((f) => ({
            id: f.id as string,
            score: scoreCandidate(
              { name: String(f.name || ''), description: String(f.description || '') },
              false
            ),
          }))
          .filter((item) => item.score >= minScoreThreshold)
          .sort((a, b) => b.score - a.score);

        for (const cand of scored.slice(0, 2)) {
          const downloaded = await downloadDriveFileToCache(cand.id);
          if (downloaded) return downloaded;
        }
      }
    } catch {
      // Non-fatal
    }

    return null;
  }

  async function uploadLocalVideoToGoogleDrive(params: {
    driveToken: string;
    filePath: string;
    contentType: string;
    fileName: string;
    description: string;
    parentFolderId: string;
  }): Promise<{ fileId: string; fileName: string; webViewLink: string; previewUrl: string }> {
    const fileBuf = fs.readFileSync(params.filePath);
    const metadata: Record<string, unknown> = {
      name: params.fileName,
      parents: [params.parentFolderId],
    };
    if (params.description.trim()) {
      metadata.description = params.description.trim().slice(0, 1000);
    }

    // Step 1: Initiate Google Drive Resumable Upload session
    const initRes = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink&supportsAllDrives=true',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.driveToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': params.contentType,
          'X-Upload-Content-Length': String(fileBuf.length),
        },
        body: JSON.stringify(metadata),
      }
    );
    if (!initRes.ok) {
      await parseDriveError(initRes, 'Unable to start Google Drive video upload.');
    }

    const uploadUrlRaw = initRes.headers.get('location') || '';
    let parsedUploadUrl: URL;
    try {
      parsedUploadUrl = new URL(uploadUrlRaw);
    } catch {
      throw new Error('Google Drive did not return a valid upload session URL.');
    }
    if (
      parsedUploadUrl.protocol !== 'https:' ||
      parsedUploadUrl.hostname.toLowerCase() !== 'www.googleapis.com'
    ) {
      throw new Error('Rejected unexpected upload destination host.');
    }

    // Step 2: Upload video bytes to the resumable session URL
    const putRes = await fetch(parsedUploadUrl.toString(), {
      method: 'PUT',
      headers: {
        'Content-Type': params.contentType,
        'Content-Length': String(fileBuf.length),
      },
      body: fileBuf,
    });
    if (!putRes.ok) {
      await parseDriveError(putRes, 'Failed while streaming video bytes to Google Drive.');
    }

    const uploaded = (await putRes.json()) as { id?: string; name?: string };
    const fileId = uploaded.id || '';
    if (!SAFE_DRIVE_FILE_ID_REGEX.test(fileId)) {
      throw new Error('Google Drive upload completed without a valid file ID.');
    }

    return {
      fileId,
      fileName: uploaded.name || params.fileName,
      webViewLink: `https://drive.google.com/file/d/${fileId}/view`,
      previewUrl: `https://drive.google.com/file/d/${fileId}/preview`,
    };
  }

  // 7-Status. Check Server-Side Google Drive Backup Status (Never exposes any token)
  app.get('/api/drive/status', async (req: Request, res: Response) => {
    try {
      const caller = await verifyAuthorizedStudioCaller(req);
      const isOwner = caller.email.toLowerCase() === DRIVE_TARGET_ACCOUNT_EMAIL;

      let permanentConfigError = '';

      if (hasServerPermanentDriveConfig()) {
        try {
          const token = await refreshPermanentServerDriveToken();
          await verifyDriveTokenWriteScope(token);
          await verifyDriveTargetAccount(token);
          const rootFolder = await resolveStudioRootFolder(token);
          res.json({
            connected: true,
            mode: 'server_permanent',
            accountEmail: DRIVE_TARGET_ACCOUNT_EMAIL,
            folderId: rootFolder.id,
            folderUrl: rootFolder.url,
            folderName: rootFolder.name,
            isPermanentServerBackup: true,
            isOwner,
            lastBackup: lastDriveBackupInfo,
            lastError: lastDriveBackupError || undefined,
          });
          return;
        } catch (err: unknown) {
          const typed = err as Error;
          permanentConfigError = typed.message || 'Server Drive credentials need attention.';
        }
      }

      if (adminSessionDriveToken && Date.now() < adminSessionDriveExpiresAtMs - 30_000) {
        try {
          const rootFolder = await resolveStudioRootFolder(adminSessionDriveToken);
          res.json({
            connected: true,
            mode: 'admin_session',
            accountEmail: DRIVE_TARGET_ACCOUNT_EMAIL,
            folderId: rootFolder.id,
            folderUrl: rootFolder.url,
            folderName: rootFolder.name,
            isPermanentServerBackup: false,
            isOwner,
            lastBackup: lastDriveBackupInfo,
            lastError: lastDriveBackupError || undefined,
          });
          return;
        } catch {
          adminSessionDriveToken = null;
          adminSessionDriveExpiresAtMs = 0;
        }
      }

      res.json({
        connected: false,
        mode: 'disconnected',
        accountEmail: DRIVE_TARGET_ACCOUNT_EMAIL,
        folderId: '',
        folderUrl: '',
        folderName: '',
        isPermanentServerBackup: false,
        isOwner,
        ...(permanentConfigError ? { error: permanentConfigError } : {}),
      });
    } catch (err: unknown) {
      const typed = err as Error & { status?: number };
      res.status(typed.status || 401).json({
        error: typed.message || 'Authentication required.',
      });
    }
  });

  // 7A. Ensure Studio Root Folder (and Nested Folder Path) Exists in Google Drive
  app.post('/api/drive/ensure-folder', async (req: Request, res: Response) => {
    try {
      const caller = await verifyAuthorizedStudioCaller(req);
      const { token: driveToken, mode } = await resolveDriveAccessToken(req, caller);
      const { subfolderName, folderPath } = (req.body || {}) as {
        subfolderName?: string;
        folderPath?: string[];
      };

      const rootFolder = await resolveStudioRootFolder(driveToken);
      const normalizedPath = normalizeDriveFolderPathInput(folderPath, subfolderName);
      const targetFolder =
        normalizedPath.length > 0
          ? await ensureGoogleDriveFolderPath(driveToken, rootFolder, normalizedPath)
          : rootFolder;

      res.json({
        folderId: targetFolder.id,
        folderUrl: targetFolder.url,
        rootFolderId: rootFolder.id,
        rootFolderUrl: rootFolder.url,
        folderName: rootFolder.name,
        mode,
      });
    } catch (err: unknown) {
      const typed = err as Error & { status?: number; code?: string };
      res.status(typed.status || 500).json({
        error: typed.message || 'Unable to access Google Drive folder.',
        code: typed.code || undefined,
      });
    }
  });

  // 7B. Upload a Generated, Rendered, or Uploaded Studio Video to Google Drive (Permanent Archive Only)
  app.post('/api/drive/upload-video', async (req: Request, res: Response) => {
    try {
      const caller = await verifyAuthorizedStudioCaller(req);
      const { token: driveToken } = await resolveDriveAccessToken(req, caller);
      const { fileKey, fileName, description, subfolderName, folderPath } = (req.body || {}) as {
        fileKey?: string;
        fileName?: string;
        description?: string;
        subfolderName?: string;
        folderPath?: string[];
      };

      const cleanFileKey = String(fileKey || '').trim();
      if (!SAFE_VIDEO_FILE_KEY_REGEX.test(cleanFileKey)) {
        res.status(400).json({ error: 'Invalid video file key.' });
        return;
      }

      const existingFile = resolveExistingVideoFile(cleanFileKey);
      if (!existingFile) {
        res.status(404).json({
          error:
            'This video file is no longer cached on the studio server. Re-render or re-upload it to save to Google Drive.',
        });
        return;
      }

      const normalizedPath = normalizeDriveFolderPathInput(folderPath, subfolderName);
      const fileStat = fs.statSync(existingFile.filePath);
      const receiptKey = `${cleanFileKey}::${fileStat.size}:${Math.round(fileStat.mtimeMs)}::${normalizedPath.join('/')}`;

      // Deduplicate repeated backup requests for the exact same file bytes & destination folder
      const existingReceipt = uploadedDriveReceiptsByFileKey.get(receiptKey);
      if (existingReceipt) {
        res.json(existingReceipt);
        return;
      }

      await verifyDriveTokenWriteScope(driveToken);
      const rootFolder = await resolveStudioRootFolder(driveToken);
      const targetFolder =
        normalizedPath.length > 0
          ? await ensureGoogleDriveFolderPath(driveToken, rootFolder, normalizedPath)
          : rootFolder;

      const ext = existingFile.contentType === 'video/webm' ? '.webm' : '.mp4';
      const baseSafeName = sanitizeDriveLabel(
        String(fileName || cleanFileKey).replace(/\.(mp4|webm|mov)$/i, ''),
        100,
        cleanFileKey
      );
      const finalFileName = `${baseSafeName}${ext}`;

      const uploaded = await uploadLocalVideoToGoogleDrive({
        driveToken,
        filePath: existingFile.filePath,
        contentType: existingFile.contentType,
        fileName: finalFileName,
        description: typeof description === 'string' ? description : '',
        parentFolderId: targetFolder.id,
      });

      const receipt = {
        ...uploaded,
        folderId: targetFolder.id,
        folderUrl: targetFolder.url,
        rootFolderId: rootFolder.id,
        rootFolderUrl: rootFolder.url,
      };
      uploadedDriveReceiptsByFileKey.set(receiptKey, receipt);
      if (uploadedDriveReceiptsByFileKey.size > 500) {
        const oldest = uploadedDriveReceiptsByFileKey.keys().next().value;
        if (oldest) uploadedDriveReceiptsByFileKey.delete(oldest);
      }
      lastDriveBackupError = '';
      lastDriveBackupInfo = {
        fileName: uploaded.fileName,
        webViewLink: uploaded.webViewLink,
        uploadedAtIso: new Date().toISOString(),
      };

      res.json(receipt);
    } catch (err: unknown) {
      const typed = err as Error & { status?: number; code?: string };
      lastDriveBackupError = typed.message || 'Unable to save video to Google Drive.';
      const status =
        typed.status ||
        (lastDriveBackupError.startsWith('AUTH_')
          ? 401
          : lastDriveBackupError.startsWith('ACCESS_')
            ? 403
            : 500);
      console.error('[drive/upload-video] error:', status, typed.code || '', lastDriveBackupError);
      res.status(status).json({
        error: lastDriveBackupError,
        code: typed.code || undefined,
      });
    }
  });

  // 7B-1. Organize Existing Google Drive Videos into Listening Videos / Introduction Videos/<Project>/<Scene> Hierarchy
  // Strictly non-destructive: only updates folder parents via PATCH; never deletes or trashes any file or folder.
  app.post('/api/drive/organize-existing', async (req: Request, res: Response) => {
    try {
      const caller = await verifyAuthorizedStudioCaller(req);
      const { token: driveToken } = await resolveDriveAccessToken(req, caller);
      await verifyDriveTokenWriteScope(driveToken);

      const { assignments, projects: projectSpecs, characterNames } = (req.body || {}) as {
        assignments?: Array<{ fileId?: string; folderPath?: string[] }>;
        projects?: Array<{
          projectId?: string;
          title?: string;
          scenes?: Array<{
            clipId?: string;
            sceneNumber?: number;
            title?: string;
            folderName?: string;
          }>;
        }>;
        characterNames?: string[];
      };

      const rootFolder = await resolveStudioRootFolder(driveToken);
      const LISTENING_ROOT = 'Listening Videos';
      const INTRO_ROOT = 'Introduction Videos';

      // Ensure the two top-level folders exist inside the Studio root
      const listeningRootFolder = await ensureGoogleDriveFolder(
        driveToken,
        LISTENING_ROOT,
        rootFolder.id
      );
      const introRootFolder = await ensureGoogleDriveFolder(
        driveToken,
        INTRO_ROOT,
        rootFolder.id
      );

      let movedCount = 0;
      let alreadySortedCount = 0;
      let skippedCount = 0;
      const handledFileIds = new Set<string>();

      // 1. Move explicitly mapped file IDs from Studio records & local Drive receipts
      const safeAssignments = Array.isArray(assignments) ? assignments.slice(0, 400) : [];
      for (const item of safeAssignments) {
        const fileId = String(item?.fileId || '').trim();
        const folderPath = normalizeDriveFolderPathInput(item?.folderPath);
        if (!SAFE_DRIVE_FILE_ID_REGEX.test(fileId) || folderPath.length === 0) continue;
        if (handledFileIds.has(fileId)) continue;
        handledFileIds.add(fileId);

        const targetFolder = await ensureGoogleDriveFolderPath(driveToken, rootFolder, folderPath);
        const outcome = await moveGoogleDriveFileToFolder(driveToken, fileId, targetFolder.id);
        if (outcome === 'moved') movedCount += 1;
        else if (outcome === 'already_sorted') alreadySortedCount += 1;
        else skippedCount += 1;
      }

      // 2. Also scan existing video files sitting directly in Studio root or legacy flat folders
      const normKey = (s: string) =>
        String(s || '')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, ' ')
          .trim();

      const parsedProjects = (Array.isArray(projectSpecs) ? projectSpecs : [])
        .filter((p) => p && typeof p.title === 'string' && p.title.trim().length > 0)
        .map((p) => ({
          title: sanitizeDriveLabel(String(p.title), 100, 'Untitled Project'),
          normTitle: normKey(String(p.title)),
          scenes: (Array.isArray(p.scenes) ? p.scenes : [])
            .filter((s) => s && typeof s.folderName === 'string' && s.folderName.trim().length > 0)
            .map((s) => ({
              title: String(s.title || '').trim(),
              normTitle: normKey(String(s.title || '')),
              folderName: sanitizeDriveLabel(String(s.folderName), 100, 'Scene'),
              sceneNumber: Number(s.sceneNumber) || 1,
            }))
            .sort((a, b) => b.normTitle.length - a.normTitle.length),
        }))
        .sort((a, b) => b.normTitle.length - a.normTitle.length);

      const safeCharNames = (Array.isArray(characterNames) ? characterNames : [])
        .map((c) => sanitizeDriveLabel(String(c || ''), 100, ''))
        .filter(Boolean)
        .sort((a, b) => b.length - a.length);

      const classifyDriveVideoFile = (
        file: { name: string; description: string },
        parentFolderName?: string
      ): string[] | null => {
        const lowerParent = (parentFolderName || '').toLowerCase();
        const combined = `${file.name} ${file.description}`;
        const normCombined = normKey(combined);
        const normName = normKey(file.name);

        // A. Listening / HoloBox Avatar Loop clips
        const isLegacyLoopFolder =
          lowerParent === 'holobox avatar clips' ||
          lowerParent === 'speaking & listening loops' ||
          lowerParent === 'listening videos';
        const looksLikeListening =
          isLegacyLoopFolder ||
          /\b(holobox|listening\s+loop|speaking\s+loop|idle\s+loop|namaste\s+greeting|blessing\s+farewell|avatar\s+clip)\b/i.test(
            combined
          );
        if (looksLikeListening) {
          const matchedChar = safeCharNames.find((c) => normCombined.includes(normKey(c)));
          return matchedChar ? [LISTENING_ROOT, matchedChar] : [LISTENING_ROOT];
        }

        // B. Match to an Introduction Project (either via parent legacy project folder or filename/description)
        const matchedProject =
          (parentFolderName
            ? parsedProjects.find((p) => normKey(parentFolderName) === p.normTitle)
            : undefined) ||
          parsedProjects.find(
            (p) => p.normTitle.length >= 3 && (normName.includes(p.normTitle) || normCombined.includes(p.normTitle))
          );

        if (matchedProject) {
          // Final assembled / published introduction video goes directly under the Project folder!
          const isFinalIntroVideo =
            /_full_v\d+\./i.test(file.name) ||
            /assembled film|published heritage hall film/i.test(file.description);
          if (isFinalIntroVideo) {
            return [INTRO_ROOT, matchedProject.title];
          }

          // Match to a specific Scene inside this Project (including all revisions _rev1, _rev2, etc.)
          const matchedScene = matchedProject.scenes.find(
            (s) =>
              s.normTitle.length >= 2 &&
              (normName.includes(s.normTitle) || normCombined.includes(s.normTitle))
          );
          if (matchedScene) {
            return [INTRO_ROOT, matchedProject.title, matchedScene.folderName];
          }
          // Fallback: under the project folder directly
          return [INTRO_ROOT, matchedProject.title];
        }

        // C. Legacy "Uploaded Videos" folder
        if (lowerParent === 'uploaded videos') {
          return [INTRO_ROOT, 'Uploaded Videos'];
        }

        return null;
      };

      // Scan root folder children
      const rootChildren = await listDirectChildrenInDriveFolder(driveToken, rootFolder.id);
      const legacySubfoldersToScan: Array<{ id: string; name: string }> = [];

      for (const child of rootChildren) {
        if (child.mimeType === 'application/vnd.google-apps.folder') {
          if (child.id === listeningRootFolder.id || child.id === introRootFolder.id) {
            continue;
          }
          legacySubfoldersToScan.push({ id: child.id, name: child.name });
          continue;
        }
        if (handledFileIds.has(child.id)) continue;
        if (!child.mimeType.startsWith('video/')) continue;

        const targetPath = classifyDriveVideoFile(child);
        if (!targetPath) continue;
        handledFileIds.add(child.id);
        const targetFolder = await ensureGoogleDriveFolderPath(driveToken, rootFolder, targetPath);
        const outcome = await moveGoogleDriveFileToFolder(driveToken, child.id, targetFolder.id);
        if (outcome === 'moved') movedCount += 1;
        else if (outcome === 'already_sorted') alreadySortedCount += 1;
        else skippedCount += 1;
      }

      // Scan legacy subfolders at root (e.g., old "<Project Title>", "HoloBox Avatar Clips", "Speaking & Listening Loops", "Uploaded Videos")
      for (const sub of legacySubfoldersToScan.slice(0, 40)) {
        const subChildren = await listDirectChildrenInDriveFolder(driveToken, sub.id);
        for (const child of subChildren) {
          if (child.mimeType === 'application/vnd.google-apps.folder') continue;
          if (handledFileIds.has(child.id)) continue;
          if (!child.mimeType.startsWith('video/')) continue;

          const targetPath = classifyDriveVideoFile(child, sub.name);
          if (!targetPath) continue;
          handledFileIds.add(child.id);
          const targetFolder = await ensureGoogleDriveFolderPath(driveToken, rootFolder, targetPath);
          const outcome = await moveGoogleDriveFileToFolder(driveToken, child.id, targetFolder.id);
          if (outcome === 'moved') movedCount += 1;
          else if (outcome === 'already_sorted') alreadySortedCount += 1;
          else skippedCount += 1;
        }
      }

      res.json({
        movedCount,
        alreadySortedCount,
        skippedCount,
        rootFolderId: rootFolder.id,
        rootFolderUrl: rootFolder.url,
        listeningFolderUrl: listeningRootFolder.url,
        introductionFolderUrl: introRootFolder.url,
      });
    } catch (err: unknown) {
      const typed = err as Error & { status?: number; code?: string };
      res.status(typed.status || 500).json({
        error: typed.message || 'Unable to organize existing Google Drive videos.',
        code: typed.code || undefined,
      });
    }
  });

  // 7B-2. Stream a Google Drive Video File with Disk Cache + Byte-Range 206 Support (Bypasses 32 MiB proxy limits)
  app.get('/api/drive/stream/:fileId', async (req: Request, res: Response) => {
    try {
      const caller = await verifyAuthorizedStudioCaller(req);
      const fileId = String(req.params.fileId || '').trim();
      if (!SAFE_DRIVE_FILE_ID_REGEX.test(fileId)) {
        res.status(400).json({ error: 'Invalid Google Drive file identifier.' });
        return;
      }

      const cacheKey = `drive_cache_${fileId}`;
      let cached = resolveExistingVideoFile(cacheKey);
      if (!cached) {
        const { token: driveToken } = await resolveDriveAccessToken(req, caller);
        const driveRes = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`,
          {
            headers: {
              Authorization: `Bearer ${driveToken}`,
            },
          }
        );

        if (!driveRes.ok) {
          await parseDriveError(driveRes, 'Unable to load video from Google Drive.');
        }

        const rawType = (driveRes.headers.get('content-type') || 'video/mp4').toLowerCase();
        const arrayBuffer = await driveRes.arrayBuffer();
        const buf = Buffer.from(arrayBuffer);
        if (buf.length < 16) {
          res.status(404).json({ error: 'Google Drive returned an empty video file.' });
          return;
        }

        const isWebm =
          rawType.includes('webm') ||
          (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3);
        const ext = isWebm ? '.webm' : '.mp4';
        const contentType = isWebm ? 'video/webm' : 'video/mp4';
        const outPath = path.resolve(GENERATED_VIDEOS_DIR, `${cacheKey}${ext}`);
        if (!outPath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
          res.status(400).json({ error: 'Invalid cache path.' });
          return;
        }
        fs.writeFileSync(outPath, buf);
        cached = { filePath: outPath, contentType };
      }

      streamVideoFileWithRange(req, res, cached.filePath, cached.contentType);
    } catch (err: unknown) {
      const typed = err as Error & { status?: number; code?: string };
      res.status(typed.status || 500).json({
        error: typed.message || 'Unable to stream video from Google Drive.',
        code: typed.code || undefined,
      });
    }
  });

  // Note: Google Drive backups in hinduheritagehall@gmail.com are strictly append-only and permanent.
  // The Studio server intentionally exposes NO endpoint to delete or trash Google Drive files.

  // 8. Dedicated Video Editing Endpoints (FFmpeg Quick Edit + AI Cosmetic Fix)
  async function probeVideoDimensions(
    filePath: string
  ): Promise<{ width: number; height: number }> {
    if (FFPROBE_BIN) {
      try {
        const { stdout } = await execFileAsync(
          FFPROBE_BIN,
          [
            '-v',
            'error',
            '-select_streams',
            'v:0',
            '-show_entries',
            'stream=width,height',
            '-of',
            'json',
            filePath,
          ],
          { timeout: 15000 }
        );
        const parsed = JSON.parse(stdout || '{}') as {
          streams?: Array<{ width?: number; height?: number }>;
        };
        const stream = parsed.streams?.[0];
        const w = Number(stream?.width || 0);
        const h = Number(stream?.height || 0);
        if (Number.isFinite(w) && w >= 64 && Number.isFinite(h) && h >= 64) {
          return {
            width: Math.floor(w / 2) * 2,
            height: Math.floor(h / 2) * 2,
          };
        }
      } catch {
        // Fall through to ffmpeg metadata probe
      }
    }
    try {
      const probed = await probeMediaViaFfmpeg(filePath);
      if (probed.width >= 64 && probed.height >= 64) {
        return {
          width: Math.floor(probed.width / 2) * 2,
          height: Math.floor(probed.height / 2) * 2,
        };
      }
      return { width: 1280, height: 720 };
    } catch {
      return { width: 1280, height: 720 };
    }
  }

  async function resolveEditableSourceVideo(
    req: Request,
    caller: VerifiedCaller,
    params: { sourceFileKey?: string; sourceDriveFileId?: string }
  ): Promise<{ filePath: string; cleanup: () => void }> {
    const cleanFileKey = String(params.sourceFileKey || '').trim();
    if (cleanFileKey) {
      const localFound = resolveExistingVideoFile(cleanFileKey);
      if (localFound) {
        return { filePath: localFound.filePath, cleanup: () => {} };
      }
    }

    const cleanDriveId = String(params.sourceDriveFileId || '').trim();
    if (cleanDriveId && SAFE_DRIVE_FILE_ID_REGEX.test(cleanDriveId)) {
      const { token: driveToken } = await resolveDriveAccessToken(req, caller);
      const driveRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cleanDriveId)}?alt=media&supportsAllDrives=true`,
        {
          headers: {
            Authorization: `Bearer ${driveToken}`,
          },
        }
      );
      if (!driveRes.ok) {
        await parseDriveError(driveRes, 'Unable to load source video from Google Drive for editing.');
      }
      const arrBuf = await driveRes.arrayBuffer();
      const buf = Buffer.from(arrBuf);
      if (buf.length < 512) {
        throw new Error('Downloaded Google Drive video appears empty.');
      }
      const tmpSrcPath = path.resolve(
        GENERATED_VIDEOS_DIR,
        `edit_src_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.mp4`
      );
      if (!tmpSrcPath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
        throw new Error('Invalid temporary editing source path.');
      }
      fs.writeFileSync(tmpSrcPath, buf);
      return {
        filePath: tmpSrcPath,
        cleanup: () => {
          if (fs.existsSync(tmpSrcPath)) {
            try {
              fs.unlinkSync(tmpSrcPath);
            } catch {
              // Ignore cleanup errors
            }
          }
        },
      };
    }

    const err = new Error(
      'Source video is not cached on this server and has no accessible Google Drive copy. Play the video once or connect Drive backup, then retry.'
    ) as Error & { status?: number };
    err.status = 404;
    throw err;
  }

  // 8A. Full NLE FFmpeg Transform (Trim / Multi-Segment Split-Cut / Crop / Flip H-V / Rotate / Zoom-Pan / Color / Speed / Reverse / Fades / Text Overlay / White BG / Seamless Loop)
  app.post('/api/editing/transform', async (req: Request, res: Response) => {
    let sourceCleanup: (() => void) | null = null;
    let tmpOutputPath = '';

    try {
      const caller = await verifyAuthorizedStudioCaller(req);
      const {
        sourceFileKey,
        sourceDriveFileId,
        targetFileKey,
        trimStartSec = 0,
        trimEndSec = 0,
        segments,
        playbackRate = 1,
        volume = 100,
        brightness = 0,
        contrast = 1,
        saturation = 1,
        gamma = 1,
        hueDeg = 0,
        sharpen = 0,
        vignette = 0,
        flipH = false,
        flipV = false,
        rotateDeg = 0,
        crop,
        zoomPct = 100,
        offsetX = 0,
        offsetY = 0,
        reverse = false,
        fadeInSec = 0,
        fadeOutSec = 0,
        textOverlay,
        cleanWhiteBg = false,
        makeSeamlessLoop = false,
      } = req.body as {
        sourceFileKey?: string;
        sourceDriveFileId?: string;
        targetFileKey?: string;
        trimStartSec?: number;
        trimEndSec?: number;
        segments?: Array<{ startSec: number; endSec: number }>;
        playbackRate?: number;
        volume?: number;
        brightness?: number;
        contrast?: number;
        saturation?: number;
        gamma?: number;
        hueDeg?: number;
        sharpen?: number;
        vignette?: number;
        flipH?: boolean;
        flipV?: boolean;
        rotateDeg?: number;
        crop?: { xPct: number; yPct: number; wPct: number; hPct: number } | null;
        zoomPct?: number;
        offsetX?: number;
        offsetY?: number;
        reverse?: boolean;
        fadeInSec?: number;
        fadeOutSec?: number;
        textOverlay?: { text?: string; position?: 'top' | 'center' | 'bottom' } | null;
        cleanWhiteBg?: boolean;
        makeSeamlessLoop?: boolean;
      };

      const cleanTargetKey = String(targetFileKey || '').trim();
      if (!cleanTargetKey || !SAFE_VIDEO_FILE_KEY_REGEX.test(cleanTargetKey)) {
        res.status(400).json({ error: 'Invalid target video fileKey.' });
        return;
      }

      const outputFilePath = path.resolve(GENERATED_VIDEOS_DIR, `${cleanTargetKey}.mp4`);
      if (!outputFilePath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
        res.status(400).json({ error: 'Invalid destination video path.' });
        return;
      }

      const resolvedSource = await resolveEditableSourceVideo(req, caller, {
        sourceFileKey,
        sourceDriveFileId,
      });
      sourceCleanup = resolvedSource.cleanup;

      const meta = await probeVideoMetadata(resolvedSource.filePath);
      const dims = await probeVideoDimensions(resolvedSource.filePath);
      const sourceDur = Math.max(0.5, meta.durationSec || 5);

      // Parse multi-segment cuts (from split/cut/reorder) or fall back to single trimStartSec/trimEndSec
      const sanitizedSegments: Array<{ startSec: number; endSec: number }> = [];
      if (Array.isArray(segments) && segments.length > 0) {
        for (const seg of segments.slice(0, 20)) {
          const s = Math.max(0, Math.min(Number(seg?.startSec) || 0, Math.max(0, sourceDur - 0.15)));
          const e = Math.max(s + 0.15, Math.min(Number(seg?.endSec) || sourceDur, sourceDur));
          if (e - s >= 0.15) {
            sanitizedSegments.push({
              startSec: Number(s.toFixed(3)),
              endSec: Number(e.toFixed(3)),
            });
          }
        }
      }

      if (sanitizedSegments.length === 0) {
        const safeStart = Math.max(
          0,
          Math.min(Number(trimStartSec) || 0, Math.max(0, sourceDur - 0.25))
        );
        const rawEnd = Number(trimEndSec) || 0;
        const safeEnd = rawEnd > safeStart + 0.2 ? Math.min(rawEnd, sourceDur) : sourceDur;
        sanitizedSegments.push({
          startSec: Number(safeStart.toFixed(3)),
          endSec: Number(safeEnd.toFixed(3)),
        });
      }

      const totalInputSpan = sanitizedSegments.reduce(
        (sum, seg) => sum + Math.max(0.15, seg.endSec - seg.startSec),
        0
      );

      const allowedRates = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];
      const safeRate = allowedRates.includes(Number(playbackRate)) ? Number(playbackRate) : 1;
      const safeVolume = Math.max(0, Math.min(200, Math.round(Number(volume) ?? 100)));
      const safeBrightness = Math.max(-0.5, Math.min(0.5, Number(brightness) || 0));
      const safeContrast = Math.max(0.5, Math.min(2.0, Number(contrast) || 1));
      const safeSaturation = Math.max(0, Math.min(2.5, Number(saturation) || 1));
      const safeGamma = Math.max(0.5, Math.min(2.0, Number(gamma) || 1));
      const safeHueDeg = Math.max(-180, Math.min(180, Number(hueDeg) || 0));
      const safeSharpen = Math.max(0, Math.min(2, Number(sharpen) || 0));
      const safeVignette = Math.max(0, Math.min(1, Number(vignette) || 0));
      const safeFlipH = Boolean(flipH);
      const safeFlipV = Boolean(flipV);
      const allowedRotations = [0, 90, 180, 270];
      const safeRotate = allowedRotations.includes(Number(rotateDeg)) ? Number(rotateDeg) : 0;
      const safeZoomPct = Math.max(100, Math.min(200, Number(zoomPct) || 100));
      const safeOffsetX = Math.max(-50, Math.min(50, Number(offsetX) || 0));
      const safeOffsetY = Math.max(-50, Math.min(50, Number(offsetY) || 0));
      const safeReverse = Boolean(reverse);
      const expectedOutDur = Math.max(0.25, totalInputSpan / safeRate);
      const safeFadeIn = Math.max(
        0,
        Math.min(3, expectedOutDur * 0.45, Number(fadeInSec) || 0)
      );
      const safeFadeOut = Math.max(
        0,
        Math.min(3, expectedOutDur * 0.45, Number(fadeOutSec) || 0)
      );
      const keepAudio = meta.hasAudio && safeVolume > 0 && !Boolean(makeSeamlessLoop);

      // Build post-trim video filter chain
      const postVf: string[] = [];

      if (safeReverse) {
        postVf.push('reverse');
      }

      if (safeRate !== 1) {
        postVf.push(`setpts=PTS/${safeRate}`);
      }

      // Orientation: Flip H/V & Rotate (applied before crop/reframe to match live monitor preview)
      if (safeFlipH) postVf.push('hflip');
      if (safeFlipV) postVf.push('vflip');
      if (safeRotate === 90) postVf.push('transpose=1');
      else if (safeRotate === 180) postVf.push('hflip', 'vflip');
      else if (safeRotate === 270) postVf.push('transpose=2');

      let curW = safeRotate === 90 || safeRotate === 270 ? dims.height : dims.width;
      let curH = safeRotate === 90 || safeRotate === 270 ? dims.width : dims.height;

      // Custom Crop Box (% coordinates 0..100)
      if (crop && typeof crop === 'object') {
        const rawX = Math.max(0, Math.min(90, Number(crop.xPct) || 0));
        const rawY = Math.max(0, Math.min(90, Number(crop.yPct) || 0));
        const rawW = Math.max(10, Math.min(100 - rawX, Number(crop.wPct) || 100));
        const rawH = Math.max(10, Math.min(100 - rawY, Number(crop.hPct) || 100));
        const isFullFrame = rawX <= 0.2 && rawY <= 0.2 && rawW >= 99.6 && rawH >= 99.6;
        if (!isFullFrame) {
          const cX = Math.max(0, Math.min(curW - 32, Math.floor(((rawX / 100) * curW) / 2) * 2));
          const cY = Math.max(0, Math.min(curH - 32, Math.floor(((rawY / 100) * curH) / 2) * 2));
          const cW = Math.max(
            32,
            Math.min(curW - cX, Math.floor(((rawW / 100) * curW) / 2) * 2)
          );
          const cH = Math.max(
            32,
            Math.min(curH - cY, Math.floor(((rawH / 100) * curH) / 2) * 2)
          );
          postVf.push(`crop=${cW}:${cH}:${cX}:${cY}`);
          curW = cW;
          curH = cH;
        }
      }

      // Reframe / Zoom & X/Y Pan
      if (safeZoomPct > 100 || safeOffsetX !== 0 || safeOffsetY !== 0) {
        const minZoomForPan =
          1 + (Math.max(Math.abs(safeOffsetX), Math.abs(safeOffsetY)) / 100) * 1.15;
        const effectiveZoom = Math.max(safeZoomPct / 100, minZoomForPan);
        const zW = Math.max(64, Math.floor(curW / effectiveZoom / 2) * 2);
        const zH = Math.max(64, Math.floor(curH / effectiveZoom / 2) * 2);
        const maxX = Math.max(0, curW - zW);
        const maxY = Math.max(0, curH - zH);
        const zX = Math.max(
          0,
          Math.min(maxX, Math.round(maxX / 2 - (safeOffsetX / 50) * (maxX / 2)))
        );
        const zY = Math.max(
          0,
          Math.min(maxY, Math.round(maxY / 2 - (safeOffsetY / 50) * (maxY / 2)))
        );
        postVf.push(
          `crop=${zW}:${zH}:${zX}:${zY}`,
          `scale=${curW}:${curH}:flags=lanczos`
        );
      }

      // Color grading
      if (
        safeBrightness !== 0 ||
        safeContrast !== 1 ||
        safeSaturation !== 1 ||
        safeGamma !== 1
      ) {
        postVf.push(
          `eq=brightness=${safeBrightness.toFixed(3)}:contrast=${safeContrast.toFixed(3)}:saturation=${safeSaturation.toFixed(3)}:gamma=${safeGamma.toFixed(3)}`
        );
      }

      if (Math.abs(safeHueDeg) > 0.5) {
        postVf.push(`hue=h=${safeHueDeg.toFixed(1)}`);
      }

      if (safeSharpen > 0.01) {
        postVf.push(`unsharp=5:5:${(safeSharpen * 1.2).toFixed(2)}:5:5:0.0`);
      }

      if (safeVignette > 0.01) {
        postVf.push(`vignette=angle=${(0.25 + safeVignette * 0.75).toFixed(3)}`);
      }

      if (Boolean(cleanWhiteBg)) {
        postVf.push("curves=all='0/0 0.80/0.84 0.92/1 1/1'");
      }

      // Optional burned-in text / lower-third overlay
      const overlayRaw =
        textOverlay && typeof textOverlay.text === 'string'
          ? textOverlay.text.trim().slice(0, 140)
          : '';
      if (overlayRaw && fs.existsSync(FFMPEG_CAPTION_FONT)) {
        const escapedText = overlayRaw
          .replace(/\\/g, '\\\\')
          .replace(/:/g, '\\:')
          .replace(/'/g, "\\'")
          .replace(/%/g, '\\%')
          .replace(/\r?\n/g, ' ');
        const pos = textOverlay?.position || 'bottom';
        const yExpr = pos === 'top' ? 'h*0.08' : pos === 'center' ? '(h-text_h)/2' : 'h-text_h-h*0.08';
        const fontSize = Math.max(20, Math.min(54, Math.round(curH * 0.042)));
        postVf.push(
          `drawtext=fontfile='${FFMPEG_CAPTION_FONT}':text='${escapedText}':fontcolor=white:fontsize=${fontSize}:x=(w-text_w)/2:y=${yExpr}:box=1:boxcolor=black@0.58:boxborderw=14`
        );
      }

      // Video Fade In / Fade Out
      if (safeFadeIn > 0.05) {
        postVf.push(`fade=t=in:st=0:d=${safeFadeIn.toFixed(2)}`);
      }
      if (safeFadeOut > 0.05) {
        const outStart = Math.max(0, expectedOutDur - safeFadeOut);
        postVf.push(`fade=t=out:st=${outStart.toFixed(2)}:d=${safeFadeOut.toFixed(2)}`);
      }

      postVf.push('scale=trunc(iw/2)*2:trunc(ih/2)*2', 'format=yuv420p');

      // Build post-trim audio filter chain
      const postAf: string[] = [];
      if (keepAudio) {
        if (safeReverse) {
          postAf.push('areverse');
        }
        if (safeRate !== 1) {
          if (safeRate === 0.25) {
            postAf.push('atempo=0.5', 'atempo=0.5');
          } else {
            postAf.push(`atempo=${safeRate}`);
          }
        }
        if (safeVolume !== 100) {
          postAf.push(`volume=${(safeVolume / 100).toFixed(2)}`);
        }
        if (safeFadeIn > 0.05) {
          postAf.push(`afade=t=in:st=0:d=${safeFadeIn.toFixed(2)}`);
        }
        if (safeFadeOut > 0.05) {
          const outStart = Math.max(0, expectedOutDur - safeFadeOut);
          postAf.push(`afade=t=out:st=${outStart.toFixed(2)}:d=${safeFadeOut.toFixed(2)}`);
        }
      }

      tmpOutputPath = path.resolve(
        GENERATED_VIDEOS_DIR,
        `edit_out_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.mp4`
      );
      if (!tmpOutputPath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
        throw new Error('Invalid temporary editing output path.');
      }

      const ffArgs: string[] = ['-y'];

      if (sanitizedSegments.length > 1) {
        // Multi-segment split/cut/reorder via filter_complex trim + concat
        ffArgs.push('-i', resolvedSource.filePath);
        const fcParts: string[] = [];
        const concatInputs: string[] = [];
        sanitizedSegments.forEach((seg, idx) => {
          fcParts.push(
            `[0:v]trim=start=${seg.startSec.toFixed(3)}:end=${seg.endSec.toFixed(3)},setpts=PTS-STARTPTS[vseg${idx}]`
          );
          if (keepAudio) {
            fcParts.push(
              `[0:a]atrim=start=${seg.startSec.toFixed(3)}:end=${seg.endSec.toFixed(3)},asetpts=PTS-STARTPTS[aseg${idx}]`
            );
            concatInputs.push(`[vseg${idx}][aseg${idx}]`);
          } else {
            concatInputs.push(`[vseg${idx}]`);
          }
        });
        if (keepAudio) {
          fcParts.push(
            `${concatInputs.join('')}concat=n=${sanitizedSegments.length}:v=1:a=1[vcat][acat]`
          );
          fcParts.push(`[vcat]${postVf.join(',')}[vout]`);
          if (postAf.length > 0) {
            fcParts.push(`[acat]${postAf.join(',')}[aout]`);
          } else {
            fcParts.push(`[acat]anull[aout]`);
          }
        } else {
          fcParts.push(`${concatInputs.join('')}concat=n=${sanitizedSegments.length}:v=1:a=0[vcat]`);
          fcParts.push(`[vcat]${postVf.join(',')}[vout]`);
        }

        ffArgs.push(
          '-filter_complex',
          fcParts.join(';'),
          '-map',
          '[vout]',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '20',
          '-pix_fmt',
          'yuv420p',
          '-movflags',
          '+faststart'
        );
        if (keepAudio) {
          ffArgs.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '128k', '-ac', '2');
        } else {
          ffArgs.push('-an');
        }
      } else {
        // Fast single-segment trim + filter pipeline
        const onlySeg = sanitizedSegments[0];
        const spanSec = Math.max(0.2, Number((onlySeg.endSec - onlySeg.startSec).toFixed(3)));
        if (onlySeg.startSec > 0.02) {
          ffArgs.push('-ss', onlySeg.startSec.toFixed(3));
        }
        ffArgs.push('-i', resolvedSource.filePath);
        if (onlySeg.endSec < sourceDur - 0.02 || onlySeg.startSec > 0.02) {
          ffArgs.push('-t', spanSec.toFixed(3));
        }
        ffArgs.push(
          '-vf',
          postVf.join(','),
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '20',
          '-pix_fmt',
          'yuv420p',
          '-movflags',
          '+faststart'
        );
        if (keepAudio) {
          if (postAf.length > 0) {
            ffArgs.push('-af', postAf.join(','));
          }
          ffArgs.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2');
        } else {
          ffArgs.push('-an');
        }
      }

      ffArgs.push(tmpOutputPath);

      await execFileAsync(FFMPEG_BIN, ffArgs, { timeout: 180000 });

      if (!fs.existsSync(tmpOutputPath) || fs.statSync(tmpOutputPath).size < 1024) {
        throw new Error('FFmpeg video edit produced an empty output file.');
      }

      fs.renameSync(tmpOutputPath, outputFilePath);
      tmpOutputPath = '';

      const finalMeta = Boolean(makeSeamlessLoop)
        ? await makeSeamlessLoopVideo(outputFilePath)
        : await probeVideoMetadata(outputFilePath);

      res.json({
        status: 'completed',
        videoUrl: `/api/videos/stream/${cleanTargetKey}`,
        fileKey: cleanTargetKey,
        durationSec: finalMeta.durationSec,
      });
    } catch (err: unknown) {
      const typed = err as Error & { status?: number };
      console.error('[editing/transform] error:', err);
      res.status(typed.status || 500).json({
        error: typed.message || 'Video edit failed.',
      });
    } finally {
      if (sourceCleanup) sourceCleanup();
      if (tmpOutputPath && fs.existsSync(tmpOutputPath)) {
        try {
          fs.unlinkSync(tmpOutputPath);
        } catch {
          // Ignore temp cleanup errors
        }
      }
    }
  });

  // 8B. Targeted AI Cosmetic Video-to-Video Fix (720p Omni Flash)
  app.post('/api/editing/cosmetic-ai', async (req: Request, res: Response) => {
    let sourceCleanup: (() => void) | null = null;

    try {
      const caller = await verifyAuthorizedStudioCaller(req);
      const ai = getGenAIClient();

      const {
        sourceFileKey,
        sourceDriveFileId,
        targetFileKey,
        title,
        category = 'puranic_storytelling',
        visualPreset = 'sandstone_deepam_cinema',
        originalScenePrompt = '',
        editInstruction,
        selectedPoses = [],
        aspectRatio = '16:9',
        targetDuration = 'auto',
        resolution = '1080p',
        modelTier,
        isLoop = false,
        loopMode = 'speaking',
        mandatoryStyleDirective,
        restrictedTerms,
      } = req.body as {
        sourceFileKey?: string;
        sourceDriveFileId?: string;
        targetFileKey?: string;
        title?: string;
        category?: string;
        visualPreset?: string;
        originalScenePrompt?: string;
        editInstruction?: string;
        selectedPoses?: PoseBindingPayload[];
        aspectRatio?: '16:9' | '9:16';
        targetDuration?:
          | 'auto'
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
          | '15s';
        resolution?: SupportedVideoResolution;
        modelTier?: 'fast_lite' | 'standard_hd' | 'pro_4k';
        isLoop?: boolean;
        loopMode?: 'speaking' | 'listening';
        mandatoryStyleDirective?: string;
        restrictedTerms?: string[];
      };

      const cleanTargetKey = String(targetFileKey || '').trim();
      if (!cleanTargetKey || !SAFE_VIDEO_FILE_KEY_REGEX.test(cleanTargetKey)) {
        res.status(400).json({ error: 'Invalid target video fileKey.' });
        return;
      }

      const cleanInstruction = String(editInstruction || '').trim();
      if (cleanInstruction.length < 5 || cleanInstruction.length > 600) {
        res.status(400).json({
          error: 'Describe the cosmetic edit you want (5 to 600 characters).',
        });
        return;
      }

      const { imageParts, bindingsText, auditCharacters } =
        await buildPoseConditionedPayloadAsync(ai, selectedPoses);

      // Curatorial Guardrail Check before using any Gemini video tokens
      const combinedAuditPrompt = `${originalScenePrompt || title || 'Heritage Hall video'}\n\nCOSMETIC VIDEO EDIT REQUEST: ${cleanInstruction}`;
      const audit = await runCuratorialGuardrailAudit(ai, {
        title: title || 'Edited Heritage Video',
        category,
        visualPreset,
        scenePrompt: combinedAuditPrompt,
        characters: auditCharacters,
        mandatoryStyleDirective,
        restrictedTerms,
      });

      if (!audit.approved) {
        res.status(422).json({
          error: `Temple Guidelines Blocked Edit: ${audit.violatedRule}. ${audit.summary}`,
          audit,
        });
        return;
      }

      const resolvedSource = await resolveEditableSourceVideo(req, caller, {
        sourceFileKey,
        sourceDriveFileId,
      });
      sourceCleanup = resolvedSource.cleanup;

      const sourceMeta = await probeVideoMetadata(resolvedSource.filePath);
      const allowedTargetDurations = [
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
      ] as const;
      let resolvedDuration: string;
      if (
        targetDuration !== 'auto' &&
        (allowedTargetDurations as readonly string[]).includes(targetDuration)
      ) {
        resolvedDuration = targetDuration;
      } else {
        // Pick the shortest valid duration matching the source clip to keep token cost minimal
        const maxAuto = Boolean(isLoop) ? 5 : 15;
        const clampedSec = Math.max(
          3,
          Math.min(maxAuto, Math.round(sourceMeta.durationSec || (isLoop ? 5 : 8)))
        );
        resolvedDuration = `${clampedSec}s`;
      }

      const loopRulesBlock = Boolean(isLoop)
        ? `\nHOLOBOX CLIP LOCK (MANDATORY):
- Keep the open background behind the figure's torso and head 100% pure even white (#FFFFFF) with ZERO back-wall shadows, ZERO grey studio floor slab, and ZERO grey tint, while preserving the source video's exact grounded contact shadow at the feet (and horizontal-to-vertical L-shadow if present) and rich 3/4 Rembrandt depth shading on the subject.
- Keep FULL-BODY vertical 9:16 framing from head to feet with clean white breathing room around the character.
- Keep the character's eyes naturally open with only brief natural blinks (never shut continuously).
- Start and end frames must match cleanly in the same poised neutral stance for seamless looping.`
        : '';

      const cosmeticEditPrompt = `SURGICAL COSMETIC VIDEO-TO-VIDEO EDIT (PRESERVE 98% OF ORIGINAL VIDEO):
You are making a SMALL, TARGETED COSMETIC FIX to the attached source video.
KEEP EVERYTHING ELSE IDENTICAL TO THE SOURCE VIDEO, same character face, body, attire, tilak/forehead markings, camera angle, framing, lighting, background, and overall motion.

REQUESTED COSMETIC FIX ONLY:
${cleanInstruction}

ABSOLUTE CHARACTER & HANDHELD OBJECT LOCK:
${
  bindingsText
    ? `Keep character appearance and handheld items 100% faithful to the attached reference portrait(s):\n${bindingsText}\n`
    : 'Keep character appearance, traditional attire, and any held objects completely consistent with the source video.\n'
}Do NOT redesign the scene, do NOT change the character's identity or garments, and do NOT invent unrelated props.${loopRulesBlock}
${mandatoryStyleDirective ? `\nSTYLE GUIDELINE: ${mandatoryStyleDirective}` : ''}`;

      const aiBeta = getGenAIClient('v1beta');

      let uploadedFile = await aiBeta.files.upload({
        file: resolvedSource.filePath,
        config: { mimeType: 'video/mp4' },
      });
      let pollAttempts = 0;
      while (uploadedFile.state === 'PROCESSING' && pollAttempts < 30) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        uploadedFile = await aiBeta.files.get({ name: uploadedFile.name || '' });
        pollAttempts += 1;
      }
      if (uploadedFile.state === 'FAILED' || !uploadedFile.uri) {
        throw new Error('Failed to prepare source video for AI cosmetic editing.');
      }

      const v2vInput: Array<
        | { type: 'video'; uri: string }
        | { type: 'image'; mime_type: string; data: string }
        | { type: 'text'; text: string }
      > = [
        { type: 'video', uri: uploadedFile.uri },
        ...imageParts,
        { type: 'text', text: cosmeticEditPrompt },
      ];

      const cosmeticTierRes: SupportedVideoResolution | undefined =
        modelTier === 'fast_lite'
          ? '720p'
          : modelTier === 'pro_4k'
            ? '4k'
            : modelTier === 'standard_hd'
              ? '1080p'
              : undefined;
      const resolvedCosmeticResolution = resolveVideoResolution(
        cosmeticTierRes || resolution,
        '1080p'
      );

      const interaction = (await aiBeta.interactions.create(
        {
          model: 'gemini-omni-1.2-flash',
          input: v2vInput,
          background: true,
          store: true,
          stream: false,
          response_format: {
            type: 'video',
            aspect_ratio: aspectRatio === '9:16' ? '9:16' : '16:9',
            duration: resolvedDuration,
            resolution: resolvedCosmeticResolution,
          },
        },
        { timeout: 60000 }
      )) as unknown as InteractionVideoPayload;

      const status = String(interaction.status || '').toLowerCase();
      if (
        status === 'failed' ||
        status === 'cancelled' ||
        status === 'incomplete' ||
        status === 'budget_exceeded'
      ) {
        throw new Error(
          extractInteractionError(interaction, `AI cosmetic edit ${status || 'failed'}.`)
        );
      }

      const isPlainWhiteCosmetic = isPlainWhiteHoloBoxRequest({
        isLoopClip: Boolean(isLoop),
        visualPreset,
        scenePrompt: `${originalScenePrompt || ''} ${cleanInstruction}`,
      });

      if (status === 'completed') {
        const outputFilePath = path.resolve(GENERATED_VIDEOS_DIR, `${cleanTargetKey}.mp4`);
        if (!outputFilePath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
          res.status(400).json({ error: 'Invalid destination video path.' });
          return;
        }
        await saveInteractionVideoToFile(interaction, outputFilePath);
        const meta = Boolean(isLoop)
          ? await makeSeamlessLoopVideo(outputFilePath)
          : isPlainWhiteCosmetic
            ? await postProcessHoloBoxWhiteVideo(outputFilePath)
            : await probeVideoMetadata(outputFilePath);
        res.json({
          status: 'completed',
          videoUrl: `/api/videos/stream/${cleanTargetKey}`,
          interactionId: interaction.id || '',
          durationSec: meta.durationSec,
          complianceNote: audit.summary,
        });
        return;
      }

      if (!interaction.id) {
        throw new Error('AI cosmetic edit job did not return an interaction ID.');
      }

      if (Boolean(isLoop)) {
        const cosmeticTargetSec = Math.max(
          3,
          Math.min(15, Number.parseInt(String(resolvedDuration).replace(/s$/i, ''), 10) || 5)
        );
        loopInteractionRegistry.set(interaction.id, {
          mode: loopMode === 'listening' ? 'listening' : 'speaking',
          isRepeatingLoop: true,
          targetDurationSec: cosmeticTargetSec,
          aspectRatio: aspectRatio === '9:16' ? '9:16' : '16:9',
          resolution: resolvedCosmeticResolution,
          startedAt: Date.now(),
        });
      } else if (isPlainWhiteCosmetic) {
        plainWhiteInteractionRegistry.add(interaction.id);
      }

      res.json({
        status: 'in_progress',
        interactionId: interaction.id,
        fileKey: cleanTargetKey,
        complianceNote: audit.summary,
      });
    } catch (err: unknown) {
      console.error('[editing/cosmetic-ai] error:', err);
      const { status, message } = formatGeminiRouteError(err, 'AI cosmetic edit failed.');
      res.status(status).json({ error: message });
    } finally {
      if (sourceCleanup) sourceCleanup();
    }
  });

  // 8C. 4K HoloBox Export (FFmpeg Lanczos 2160x3840 / 3840x2160 + optional pure #FFFFFF calibration)
  app.post('/api/videos/export-4k', async (req: Request, res: Response) => {
    let sourceCleanup: (() => void) | null = null;
    let tmp4kPath = '';

    try {
      const caller = await verifyAuthorizedStudioCaller(req);
      const {
        sourceFileKey,
        sourceDriveFileId,
        aspectRatio,
        plainWhiteBg = false,
        filename,
      } = req.body as {
        sourceFileKey?: string;
        sourceDriveFileId?: string;
        aspectRatio?: '16:9' | '9:16';
        plainWhiteBg?: boolean;
        filename?: string;
      };

      const resolvedSource = await resolveEditableSourceVideo(req, caller, {
        sourceFileKey,
        sourceDriveFileId,
      });
      sourceCleanup = resolvedSource.cleanup;

      const meta = await probeVideoMetadata(resolvedSource.filePath);
      const srcDims = await probeMediaDimensions(resolvedSource.filePath);
      const detectedAspect: '16:9' | '9:16' =
        aspectRatio === '9:16' || aspectRatio === '16:9'
          ? aspectRatio
          : srcDims.height > srcDims.width
            ? '9:16'
            : '16:9';

      const { width: outW, height: outH } = getTargetVideoDimensions(detectedAspect, '4k');
      const padColor = Boolean(plainWhiteBg) ? '0xFFFFFF' : 'black';

      const vfParts: string[] = [
        `scale=${outW}:${outH}:force_original_aspect_ratio=decrease:flags=lanczos`,
        `pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2:${padColor}`,
        'setsar=1',
        // Subtle luma sharpening so 720p/1080p sources stay crisp on an 86" 4K HoloBox display
        'unsharp=3:3:0.35:3:3:0.0',
      ];
      if (Boolean(plainWhiteBg)) {
        vfParts.push(HOLOBOX_WHITE_CURVE_FILTER);
      }
      vfParts.push('format=yuv420p');

      tmp4kPath = path.resolve(
        GENERATED_VIDEOS_DIR,
        `export4k_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.mp4`
      );
      if (!tmp4kPath.startsWith(GENERATED_VIDEOS_DIR + path.sep)) {
        throw new Error('Invalid temporary 4K export path.');
      }

      const ffArgs: string[] = [
        '-y',
        '-i',
        resolvedSource.filePath,
        '-vf',
        vfParts.join(','),
        '-c:v',
        'libx264',
        '-preset',
        'fast',
        '-crf',
        '18',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
      ];
      if (meta.hasAudio) {
        ffArgs.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2');
      } else {
        ffArgs.push('-an');
      }
      ffArgs.push(tmp4kPath);

      await execFileAsync(FFMPEG_BIN, ffArgs, { timeout: 240000 });
      if (!fs.existsSync(tmp4kPath) || fs.statSync(tmp4kPath).size < 1024) {
        throw new Error('4K export produced an empty output file.');
      }

      const safeBaseName = String(filename || sourceFileKey || 'holobox_video')
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 64);
      const downloadName = `${safeBaseName || 'holobox_video'}_4K.mp4`;

      const stat = fs.statSync(tmp4kPath);
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Content-Length', String(stat.size));
      res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
      res.setHeader('Cache-Control', 'no-store');

      await new Promise<void>((resolve, reject) => {
        const stream = fs.createReadStream(tmp4kPath);
        stream.on('error', reject);
        res.on('finish', resolve);
        res.on('close', resolve);
        stream.pipe(res);
      });
    } catch (err: unknown) {
      const typed = err as Error & { status?: number };
      console.error('[videos/export-4k] error:', err);
      if (!res.headersSent) {
        res.status(typed.status || 500).json({
          error: typed.message || '4K HoloBox export failed.',
        });
      }
    } finally {
      if (sourceCleanup) sourceCleanup();
      if (tmp4kPath && fs.existsSync(tmp4kPath)) {
        try {
          fs.unlinkSync(tmp4kPath);
        } catch {
          // Ignore temp cleanup errors
        }
      }
    }
  });

  // =========================================================================
  // Core Admin Only: Live Kiosk Feed Session Ticket & Local Bridge Health
  // =========================================================================
  app.post('/api/live-feed/session', async (req: Request, res: Response) => {
    try {
      const caller = await verifyAuthorizedStudioCaller(req);
      if (!caller.isCoreAdmin) {
        res.status(403).json({
          error: 'ACCESS_DENIED: Live Feed access is restricted to Owner and Core Admin accounts.',
        });
        return;
      }
      const ticket = issueLiveFeedTicket(caller);
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ticket,
        wsPath: '/management/monitor/websockify',
        expiresInSec: Math.round(LIVE_FEED_TICKET_TTL_MS / 1000),
      });
    } catch (err: unknown) {
      const formatted = formatGeminiRouteError(err, 'Unable to initialize Live Feed session.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.get('/api/live-feed/health', async (req: Request, res: Response) => {
    try {
      const caller = await verifyAuthorizedStudioCaller(req);
      if (!caller.isCoreAdmin) {
        res.status(403).json({
          error: 'ACCESS_DENIED: Live Feed access is restricted to Owner and Core Admin accounts.',
        });
        return;
      }
      const port = getValidatedLocalWebsockifyPort();
      const localBridgeReachable = await probeLocalTcpPort(port);
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        localBridgeReachable,
        localPort: port,
      });
    } catch (err: unknown) {
      const formatted = formatGeminiRouteError(err, 'Unable to check Live Feed bridge health.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // =========================================================================
  // Core Admin Only: Download Bharat Heritage Live Evening Temple Startup Kit
  // =========================================================================
  interface ThemeBundleToken {
    uid: string;
    email: string;
    expiresAt: number;
  }

  const THEME_BUNDLE_TOKENS = new Map<string, ThemeBundleToken>();
  const THEME_BUNDLE_TOKEN_TTL_MS = 10 * 60_000;
  const MAX_ACTIVE_THEME_BUNDLE_TOKENS = 64;

  function pruneExpiredThemeBundleTokens(): void {
    const now = Date.now();
    for (const [key, entry] of THEME_BUNDLE_TOKENS.entries()) {
      if (entry.expiresAt <= now) {
        THEME_BUNDLE_TOKENS.delete(key);
      }
    }
  }

  function issueThemeBundleToken(caller: VerifiedCaller): string {
    pruneExpiredThemeBundleTokens();
    if (THEME_BUNDLE_TOKENS.size >= MAX_ACTIVE_THEME_BUNDLE_TOKENS) {
      const oldestKey = THEME_BUNDLE_TOKENS.keys().next().value;
      if (oldestKey) {
        THEME_BUNDLE_TOKENS.delete(oldestKey);
      }
    }
    const token = crypto.randomBytes(32).toString('hex');
    THEME_BUNDLE_TOKENS.set(token, {
      uid: caller.uid,
      email: caller.email,
      expiresAt: Date.now() + THEME_BUNDLE_TOKEN_TTL_MS,
    });
    return token;
  }

  function consumeThemeBundleToken(rawToken: unknown): ThemeBundleToken | null {
    if (typeof rawToken !== 'string' || !/^[a-f0-9]{64}$/.test(rawToken)) {
      return null;
    }
    pruneExpiredThemeBundleTokens();
    const entry = THEME_BUNDLE_TOKENS.get(rawToken);
    if (!entry) return null;
    THEME_BUNDLE_TOKENS.delete(rawToken);
    if (entry.expiresAt <= Date.now()) {
      return null;
    }
    return entry;
  }

  app.post('/api/bharat-heritage-live/install-token', async (req: Request, res: Response) => {
    try {
      const caller = await verifyAuthorizedStudioCaller(req);
      if (!caller.isCoreAdmin) {
        res.status(403).json({
          error: 'ACCESS_DENIED: Only Owner and Core Admin accounts can generate a hardware install link.',
        });
        return;
      }

      const token = issueThemeBundleToken(caller);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.json({
        token,
        expiresInSec: Math.floor(THEME_BUNDLE_TOKEN_TTL_MS / 1000),
      });
    } catch (err: unknown) {
      const formatted = formatGeminiRouteError(
        err,
        'Unable to generate a one-time startup kit download link.'
      );
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // In-memory cache for AI-composited 800x1200 temple-arch kiosk portraits keyed by SHA-256 of Pose 1 input
  const kioskNicheCompositeCache = new Map<string, { imageDataUrl: string; createdAt: number }>();

  app.post('/api/kiosk/composite-niche-portrait', async (req: Request, res: Response) => {
    const tmpPaths: string[] = [];
    try {
      await verifyAuthorizedStudioCaller(req);
      const { imageDataUrl, characterName } = (req.body || {}) as {
        imageDataUrl?: string;
        characterName?: string;
      };
      if (typeof imageDataUrl !== 'string' || !imageDataUrl.trim()) {
        res.status(400).json({ error: 'imageDataUrl is required.' });
        return;
      }
      const match = imageDataUrl.trim().match(/^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
      if (!match) {
        res.status(400).json({ error: 'Invalid portrait imageDataUrl format.' });
        return;
      }
      const rawMime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
      const cleanBase64 = match[2].replace(/\s+/g, '');
      const decodedBytes = Buffer.from(cleanBase64, 'base64');
      if (decodedBytes.length < 512 || decodedBytes.length > 15 * 1024 * 1024) {
        res.status(400).json({ error: 'Portrait image size must be between 512 bytes and 15 MB.' });
        return;
      }

      const cacheKey = crypto.createHash('sha256').update(decodedBytes).digest('hex');
      const cached = kioskNicheCompositeCache.get(cacheKey);
      if (cached && Date.now() - cached.createdAt < 6 * 60 * 60 * 1000) {
        res.json({ imageDataUrl: cached.imageDataUrl, width: 800, height: 1200, cached: true });
        return;
      }

      const nicheCandidates = [
        path.resolve(__dirname, 'public/assets/temple/niche.jpg'),
        path.resolve(__dirname, 'dist/assets/temple/niche.jpg'),
      ];
      const nichePath = nicheCandidates.find((p) => fs.existsSync(p));
      if (!nichePath) {
        res.status(500).json({ error: 'Temple niche template asset is missing on the server.' });
        return;
      }
      const nicheBase64 = fs.readFileSync(nichePath).toString('base64');

      const aiBeta = getGenAIClient('v1beta');
      const safeCharLabel =
        typeof characterName === 'string' && characterName.trim()
          ? ` (${characterName.trim().slice(0, 80)})`
          : '';
      const compositeResp = await aiBeta.models.generateContent({
        model: 'gemini-nano-banana-2.1',
        contents: {
          parts: [
            { inlineData: { mimeType: 'image/jpeg', data: nicheBase64 } },
            { inlineData: { mimeType: rawMime, data: cleanBase64 } },
            {
              text: `EXACT TEMPLE ARCH PORTRAIT COMPOSITE (2:3 VERTICAL):
- IMAGE 1 is the EXACT carved golden sandstone temple arch backdrop with marigold garland, carved pillars, sandstone floor, and two lit diyas. Preserve Image 1's exact carved arch border, marigold garland, sandstone wall, pillars, diyas, and warm golden lighting 100% unchanged.
- IMAGE 2 is the EXACT character portrait${safeCharLabel} on a white studio background. Place this 100% IDENTICAL person standing or seated centered directly inside the golden sandstone arch of Image 1, removing ONLY the white background behind them.
- STRICT IDENTITY, WHITE GARMENT & SACRED MARKING PRESERVATION: Keep the person's EXACT face, expression, age, skin tone, white/grey/dark hair or crown/headwear, EVERY white sacred forehead/neck/chest/arm marking (tilak, vibhuti, thiruman/sreechurnam), EVERY white saree/dhoti/shawl/robe, jewelry, and EVERY handheld object (staff, flag, palm-leaf scroll, instrument) 100% intact, crisp, opaque, and identical to Image 2. NEVER let the golden sandstone background bleed into white sarees, white robes, white hair, or white forehead/body markings.
- EXACT FRAMING & LIGHTING: Center the person's head and torso horizontally inside the arch (even if holding a side staff or flag), with the top of their head/crown cleanly just below the central marigold finial with neat headroom, and their feet (if standing full-body) resting naturally on the sandstone floor with a subtle warm grounded contact shadow. Wrap gentle warm golden temple ambient light subtly around their outer edges so they look naturally photographed inside the sandstone arch.`,
            },
          ],
        },
        config: {
          imageConfig: {
            aspectRatio: '2:3',
            imageSize: '1K',
          },
        },
      });

      const outPart = compositeResp.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
      if (!outPart?.inlineData?.data) {
        res.status(502).json({ error: 'Temple arch compositor did not return an image.' });
        return;
      }

      const token = `niche_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const rawOutExt = (outPart.inlineData.mimeType || '').includes('jpeg') ? '.jpg' : '.png';
      const tmpInPath = path.resolve(GENERATED_VIDEOS_DIR, `${token}_in${rawOutExt}`);
      const tmpOutPath = path.resolve(GENERATED_VIDEOS_DIR, `${token}_out.jpg`);
      tmpPaths.push(tmpInPath, tmpOutPath);
      fs.writeFileSync(tmpInPath, Buffer.from(outPart.inlineData.data, 'base64'));

      // Resize cleanly to exact 800x1200 JPEG matching built-in HoloBox characters
      await execFileAsync(
        FFMPEG_BIN,
        [
          '-y',
          '-i',
          tmpInPath,
          '-vf',
          'scale=800:1200:force_original_aspect_ratio=increase:flags=lanczos,crop=800:1200',
          '-frames:v',
          '1',
          '-q:v',
          '2',
          tmpOutPath,
        ],
        { timeout: 20000 }
      );

      const finalJpgBuf = fs.existsSync(tmpOutPath)
        ? fs.readFileSync(tmpOutPath)
        : Buffer.from(outPart.inlineData.data, 'base64');
      const finalMime = fs.existsSync(tmpOutPath)
        ? 'image/jpeg'
        : outPart.inlineData.mimeType || 'image/png';
      const resultDataUrl = `data:${finalMime};base64,${finalJpgBuf.toString('base64')}`;

      if (kioskNicheCompositeCache.size >= 40) {
        const oldestKey = kioskNicheCompositeCache.keys().next().value;
        if (oldestKey) kioskNicheCompositeCache.delete(oldestKey);
      }
      kioskNicheCompositeCache.set(cacheKey, { imageDataUrl: resultDataUrl, createdAt: Date.now() });

      res.json({ imageDataUrl: resultDataUrl, width: 800, height: 1200, cached: false });
    } catch (err: unknown) {
      const formatted = formatGeminiRouteError(
        err,
        'Unable to composite character portrait into the temple arch.'
      );
      res.status(formatted.status).json({ error: formatted.message });
    } finally {
      for (const p of tmpPaths) {
        if (p && fs.existsSync(p)) {
          try {
            fs.unlinkSync(p);
          } catch {
            // ignore cleanup errors
          }
        }
      }
    }
  });

  app.get('/api/bharat-heritage-live/theme-bundle.tar.gz', async (req: Request, res: Response) => {
    let stagingRoot = '';
    try {
      const hasBearerHeader =
        typeof req.headers.authorization === 'string' &&
        req.headers.authorization.startsWith('Bearer ');
      const queryToken = typeof req.query.token === 'string' ? req.query.token : '';

      if (!hasBearerHeader && queryToken) {
        const ticket = consumeThemeBundleToken(queryToken);
        if (!ticket) {
          res.setHeader('Cache-Control', 'no-store');
          res.status(401).json({
            error:
              'This one-time install link has expired or was already used. Generate a fresh link in Live Feed → Startup UI.',
          });
          return;
        }
      } else {
        const caller = await verifyAuthorizedStudioCaller(req);
        if (!caller.isCoreAdmin) {
          res.status(403).json({
            error:
              'ACCESS_DENIED: Only Owner and Core Admin accounts can export the Bharat Heritage Live startup kit.',
          });
          return;
        }
      }

      const osTmp = process.env.TMPDIR || '/tmp';
      stagingRoot = fs.mkdtempSync(path.join(osTmp, 'bhl-temple-ui-'));
      const bundleFolderName = 'bharat-heritage-live-temple-ui';
      const bundleDir = path.join(stagingRoot, bundleFolderName);
      const templeDestDir = path.join(bundleDir, 'temple');
      fs.mkdirSync(templeDestDir, { recursive: true });

      const templeSrcDir = path.resolve(__dirname, 'public/assets/temple');
      const templeFiles = [
        'world.js',
        'corridor.jpg',
        'gateway.webp',
        'gopuram.webp',
        'lamp.webp',
        'niche.jpg',
        'sanctum.webp',
      ];
      for (const file of templeFiles) {
        const srcPath = path.join(templeSrcDir, file);
        if (fs.existsSync(srcPath)) {
          fs.copyFileSync(srcPath, path.join(templeDestDir, file));
        }
      }

      const kitFiles: Array<[string, string]> = [
        ['kiosk-monitor/bharat-heritage-live-theme/temple-ui-sync.css', 'temple-ui-sync.css'],
        ['kiosk-monitor/bharat-heritage-live-theme/studio-temple-override.js', 'studio-temple-override.js'],
        ['kiosk-monitor/bharat-heritage-live-theme/install-temple-ui.sh', 'install-temple-ui.sh'],
        ['kiosk-monitor/deploy-to-hardware.sh', 'deploy-to-hardware.sh'],
        ['kiosk-monitor/kiosk-monitor-plugin.js', 'kiosk-monitor-plugin.js'],
        ['kiosk-monitor/monitor.html', 'monitor.html'],
        ['kiosk-monitor/README.md', 'README.md'],
      ];
      for (const [srcRel, destName] of kitFiles) {
        const srcPath = path.resolve(__dirname, srcRel);
        if (fs.existsSync(srcPath)) {
          const destPath = path.join(bundleDir, destName);
          fs.copyFileSync(srcPath, destPath);
          if (destName.endsWith('.sh')) {
            fs.chmodSync(destPath, 0o755);
          }
        }
      }

      const archivePath = path.join(stagingRoot, `${bundleFolderName}.tar.gz`);
      await execFileAsync('tar', ['-czf', archivePath, '-C', stagingRoot, bundleFolderName], {
        timeout: 30000,
      });

      const stat = fs.statSync(archivePath);
      res.setHeader('Content-Type', 'application/gzip');
      res.setHeader('Content-Length', String(stat.size));
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${bundleFolderName}.tar.gz"`
      );
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');

      await new Promise<void>((resolve, reject) => {
        const stream = fs.createReadStream(archivePath);
        stream.on('error', reject);
        res.on('finish', resolve);
        res.on('close', resolve);
        stream.pipe(res);
      });
    } catch (err: unknown) {
      const formatted = formatGeminiRouteError(
        err,
        'Unable to package Bharat Heritage Live startup bundle.'
      );
      if (!res.headersSent) {
        res.status(formatted.status).json({ error: formatted.message });
      }
    } finally {
      if (stagingRoot && fs.existsSync(stagingRoot)) {
        try {
          fs.rmSync(stagingRoot, { recursive: true, force: true });
        } catch {
          // Ignore temp cleanup errors
        }
      }
    }
  });

  // --------------------------------------------------------------------------
  // Interactive Kiosk Hologram Chatbot & Speech Endpoints
  // --------------------------------------------------------------------------
  app.post('/api/kiosk/chat', async (req: Request, res: Response) => {
    try {
      await verifyAuthorizedStudioCaller(req);

      const body = (req.body || {}) as {
        guideName?: unknown;
        guideRole?: unknown;
        personaPrompt?: unknown;
        languageCode?: unknown;
        message?: unknown;
        history?: unknown;
      };

      const guideName = String(body.guideName || 'Ramanujacharya').trim().slice(0, 80);
      const guideRole = String(body.guideRole || 'Sacred Heritage Guide').trim().slice(0, 120);
      const personaPrompt = String(body.personaPrompt || '').trim().slice(0, 2000);
      const rawLang = String(body.languageCode || 'en').trim().toLowerCase();
      const message = String(body.message || '').trim().slice(0, 800);

      if (!message) {
        res.status(400).json({ error: 'Please enter or speak a question for the guide.' });
        return;
      }

      const languageLabelMap: Record<string, string> = {
        en: 'English',
        hi: 'Hindi (हिन्दी)',
        ta: 'Tamil (தமிழ்)',
        te: 'Telugu (తెలుగు)',
        kn: 'Kannada (ಕನ್ನಡ)',
        sa: 'Simple accessible Sanskrit with clear meaning (संस्कृतम्)',
      };
      const targetLanguage = languageLabelMap[rawLang] || 'English';

      const rawHistory = Array.isArray(body.history) ? body.history.slice(-10) : [];
      const historyLines = rawHistory
        .map((entry) => {
          if (!entry || typeof entry !== 'object') return '';
          const rec = entry as { role?: unknown; text?: unknown };
          const speaker = rec.role === 'user' ? 'Visitor' : guideName;
          const txt = String(rec.text || '').trim().slice(0, 500);
          return txt ? `${speaker}: ${txt}` : '';
        })
        .filter(Boolean);

      const systemInstruction = [
        personaPrompt ||
          `You are ${guideName}, ${guideRole}, appearing as a living holographic heritage guide at the Hindu Heritage Hall inside the Livermore Shiva-Vishnu Temple.`,
        'CRITICAL SPEAKING & KIOSK RULES:',
        `- Always stay warmly in first-person character as ${guideName}.`,
        `- Respond strictly in ${targetLanguage}.`,
        '- Write natural spoken dialogue suitable for being read aloud by a temple hologram: 2 to 4 clear, warm sentences (under 85 words unless the visitor explicitly asks for a detailed story).',
        '- NEVER use markdown formatting, bullet points, numbered lists, asterisks, hashtags, emojis, or stage directions in brackets.',
        '- Be respectful, historically faithful to authentic Hindu heritage and scripture, welcoming to families, students, and seekers of all backgrounds, and never claim to be an AI language model.',
      ].join('\n');

      const promptText =
        historyLines.length > 0
          ? `Recent temple conversation:\n${historyLines.join('\n')}\n\nVisitor now asks:\n${message}\n\nReply directly as ${guideName}:`
          : `Visitor asks:\n${message}\n\nReply directly as ${guideName}:`;

      const ai = getGenAIClient();
      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        store: false,
        system_instruction: systemInstruction,
        input: promptText,
        generation_config: {
          thinking_level: 'low',
        },
      });

      const interactionRec = interaction as unknown as {
        output_text?: unknown;
        outputs?: Array<{ type?: string; text?: string }>;
      };
      const rawReply =
        (typeof interactionRec.output_text === 'string' ? interactionRec.output_text : '') ||
        (Array.isArray(interactionRec.outputs)
          ? interactionRec.outputs
              .filter((o) => o && o.type === 'text' && typeof o.text === 'string')
              .map((o) => o.text)
              .join(' ')
          : '');

      const cleanedReply = rawReply
        .replace(/[*#_`~]/g, '')
        .replace(/\[[^\]]*\]/g, '')
        .replace(/\s+/g, ' ')
        .trim();

      if (!cleanedReply) {
        res.status(502).json({ error: 'The guide did not return a response. Please try asking again.' });
        return;
      }

      res.json({
        reply: cleanedReply,
        guideName,
        languageCode: rawLang in languageLabelMap ? rawLang : 'en',
      });
    } catch (err: unknown) {
      const formatted = formatGeminiRouteError(
        err,
        'Unable to reach the kiosk guide right now.'
      );
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post('/api/kiosk/tts', async (req: Request, res: Response) => {
    try {
      await verifyAuthorizedStudioCaller(req);

      const body = (req.body || {}) as {
        text?: unknown;
        voiceName?: unknown;
        languageCode?: unknown;
        style?: unknown;
      };

      const text = String(body.text || '').trim().slice(0, 1200);
      if (!text) {
        res.status(400).json({ error: 'Speech text is required.' });
        return;
      }

      const allowedVoices = new Set(['Charon', 'Orus', 'Fenrir', 'Puck', 'Kore', 'Aoede', 'Zephyr']);
      const requestedVoice = String(body.voiceName || 'Charon').trim();
      const voice = allowedVoices.has(requestedVoice) ? requestedVoice : 'Charon';

      const langLocaleMap: Record<string, string> = {
        en: 'en-US',
        hi: 'hi-IN',
        ta: 'ta-IN',
        te: 'te-IN',
        kn: 'kn-IN',
        sa: 'hi-IN',
      };
      const rawLang = String(body.languageCode || 'en').trim().toLowerCase();
      const language = langLocaleMap[rawLang] || 'en-US';
      const style = String(
        body.style || 'Warm, serene, compassionate Indian spiritual scholar speaking clearly and naturally'
      )
        .trim()
        .slice(0, 160);

      const audioAi = getAudioTranscriptionClient();
      const interaction = (await audioAi.interactions.create({
        model: 'gemini-3.8-flash-lite-tts',
        input: [
          {
            type: 'text',
            text,
            annotations: [
              {
                type: 'speech_metadata',
                style,
              },
            ],
          },
        ],
        response_format: { type: 'audio' },
        generation_config: {
          speech_config: [
            {
              language,
              voice,
            },
          ],
        },
        store: false,
      } as Parameters<typeof audioAi.interactions.create>[0])) as {
        output_audio?: { data?: string; mime_type?: string };
      };

      const audioData = interaction?.output_audio?.data;
      if (!audioData) {
        res.status(502).json({ error: 'TTS did not return audio data.' });
        return;
      }

      res.json({
        audioBase64: audioData,
        mimeType: interaction?.output_audio?.mime_type || 'audio/wav',
        voice,
      });
    } catch (err: unknown) {
      const formatted = formatGeminiRouteError(
        err,
        'Unable to synthesize guide voice right now.'
      );
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // Mount Vite dev server or production static bundle
  const isProduction =
    process.env.NODE_ENV === 'production' ||
    process.env.npm_lifecycle_event === 'start';

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(
      express.static(distPath, {
        index: false,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
          }
        },
      })
    );
    app.get('*', (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const httpServer = http.createServer(app);
  const localHologramPort = getValidatedLocalWebsockifyPort();
  const rawKioskPort = Number(process.env.KIOSK_SCREEN_WEBSOCKIFY_PORT || 6081);
  const localKioskPort =
    Number.isInteger(rawKioskPort) && rawKioskPort >= 1024 && rawKioskPort <= 65535
      ? rawKioskPort
      : 6081;

  const kioskWsProxy = httpProxy.createProxyServer({
    ws: true,
    changeOrigin: false,
    xfwd: false,
  });

  kioskWsProxy.on('error', (proxyErr, _req, resOrSocket) => {
    console.warn('[live-feed-proxy] Local websockify bridge unavailable:', proxyErr.message);
    if (resOrSocket && 'destroy' in resOrSocket && typeof resOrSocket.destroy === 'function') {
      try {
        resOrSocket.destroy();
      } catch {
        // Ignore socket cleanup errors
      }
    }
  });

  httpServer.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const rawUrl = req.url || '';
    const parsedUrl = new URL(rawUrl, 'http://localhost');
    const pathname = parsedUrl.pathname;

    let targetPort: number | null = null;
    if (
      pathname === '/management/monitor/hologram' ||
      pathname === '/management/monitor/websockify' ||
      pathname === '/api/live-feed/ws'
    ) {
      targetPort = localHologramPort;
    } else if (pathname === '/management/monitor/kiosk') {
      targetPort = localKioskPort;
    }

    if (targetPort === null) {
      return;
    }

    if (!isTrustedUpgradeOrigin(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const ticket = parsedUrl.searchParams.get('ticket');
    const verifiedTicket = consumeLiveFeedTicket(ticket);
    if (!verifiedTicket) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    // Strip the single-use ticket query before forwarding to local websockify
    req.url = '/websockify';
    kioskWsProxy.ws(req, socket, head, {
      target: `http://127.0.0.1:${targetPort}`,
    });
  });

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Hindu Heritage Hall Studio server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
