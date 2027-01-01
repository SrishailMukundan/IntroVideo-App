/**
 * Bharat Heritage Live
 * Created by Shivam Singhal for the Hindu Community and Cultural Center
 * in Livermore, California.
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const handleKioskRoutes = require('./kiosk/routes');
const handleTestingSession = require('./management/testing-session');
const { VOICE, GEMINI_MODEL, MODELS, liveSession, geminiSession, sessionCost, readAccent } = require('./live-session');
const { liveAvatars } = handleKioskRoutes;
const updateMainAppSession = require('./main-app-session')();
const { execFileSync } = require('child_process');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const SERVER_CONFIG_PATH = process.env.SERVER_CONFIG_PATH || path.join(__dirname, 'server-config.json');
const HTTP_PORT = Number(process.env.HTTP_PORT || 8000);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 8443);
const CERT_DIR = path.join(__dirname, 'certs');
const HTTPS_KEY_PATH = process.env.HTTPS_KEY_PATH || path.join(CERT_DIR, 'localhost-key.pem');
const HTTPS_CERT_PATH = process.env.HTTPS_CERT_PATH || path.join(CERT_DIR, 'localhost-cert.pem');

function loadServerConfig() {
  try {
    const config = JSON.parse(fs.readFileSync(SERVER_CONFIG_PATH, 'utf8'));
    return config && typeof config === 'object' ? config : {};
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new Error(`Unable to read server configuration at ${SERVER_CONFIG_PATH}: ${error.message}`);
    }
    return {};
  }
}

const serverConfig = loadServerConfig();
const SITE_USERNAME = String(process.env.SITE_USERNAME || serverConfig.SITE_USERNAME || '').trim();
const SITE_PASSWORD = String(process.env.SITE_PASSWORD || serverConfig.SITE_PASSWORD || '');
if (!SITE_USERNAME || !SITE_PASSWORD) {
  throw new Error(
    'Site credentials are missing. Set SITE_USERNAME and SITE_PASSWORD or create software/server-config.json from server-config.example.json.'
  );
}
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const sessions = new Map();
const managementSessions = new Map();

const loadGeminiSdk = () => import('@google/genai');

function runtimeConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) || {};
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {};
  }
}

function isManagementInterfaceEnabled() {
  try {
    const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return config.MANAGEMENT_INTERFACE_ENABLED !== false;
  } catch (error) {
    console.error('Unable to read the management interface setting; keeping the interface enabled:', error);
    return true;
  }
}

const MANAGEMENT_INTERFACE_ENABLED = isManagementInterfaceEnabled();
const DEFAULT_AVATARS = {
  vedavyasa: {
    id: 'vedavyasa',
    name: 'Vedavyasa',
    subtitle: 'Sage of sacred wisdom',
    description: 'Compiler of the Vedas and author of the Mahabharata, offering clarity on dharma and timeless truth.'
  }
};
// Keep the deployable application separate from the usually much larger avatar
// media bundle. Deployments may place that bundle anywhere by setting
// AVATAR_ASSETS_DIR; the repository layout uses the sibling directory by default.
const DATA_DIR = path.resolve(process.env.AVATAR_ASSETS_DIR || path.join(__dirname, '..', 'avatar-assets'));
const ANALYTICS_PATH = process.env.ANALYTICS_PATH || path.join(DATA_DIR, 'management-data.json');
const AVATAR_CATALOG_PATH = process.env.AVATAR_CATALOG_PATH || path.join(DATA_DIR, 'catalog.json');
const VOICE_SETTINGS_PATH = process.env.VOICE_SETTINGS_PATH || path.join(DATA_DIR, 'voice-settings.json');
const generalSettings = require('./general-settings')(process.env.GENERAL_SETTINGS_PATH || path.join(DATA_DIR, 'general-settings.json'));
const VOICES = {
  openai: [VOICE, 'aabha', 'meridian', 'vesper', 'stone', 'ripple', 'beacon', 'cinder', 'tempo', 'quartz', 'willow', 'gleam', 'delta', 'bossa'],
  gemini: ['Charon', 'Kore', 'Fenrir', 'Aoede', 'Puck', 'Zephyr', 'Leda', 'Orus', 'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina', 'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar', 'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix', 'Sadachbia', 'Sadaltager', 'Sulafat']
};

function readVoiceSettings() {
  try {
    return JSON.parse(fs.readFileSync(VOICE_SETTINGS_PATH, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {};
  }
}

const keyNames = { openai: 'OPENAI_API_KEY', gemini: 'GEMINI_API_KEY' };

function sharedKey(provider, config) {
  const name = keyNames[provider];
  return process.env[name] || config[name] || '';
}

function keyStatus(config) {
  return Object.fromEntries(Object.entries(keyNames).map(([provider, name]) =>
    [provider, process.env[name] ? 'environment' : config[name] ? 'configured' : 'missing']));
}

function saveSharedKeys(config, changes) {
  const next = { ...config };
  for (const [provider, value] of Object.entries(changes)) {
    if (value) next[keyNames[provider]] = value;
  }
  const temp = CONFIG_PATH + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, CONFIG_PATH);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
  return next;
}

function avatarVoiceSettings(avatar, provider) {
  const saved = readVoiceSettings()[avatar]?.[provider];
  return {
    voice: VOICES[provider].includes(saved?.voice) ? saved.voice : VOICES[provider][0],
    apiKey: sharedKey(provider, runtimeConfig())
  };
}

function voiceSettingsSummary(avatar) {
  return Object.fromEntries(Object.entries(VOICES).map(([provider, voices]) => {
    const { voice } = avatarVoiceSettings(avatar, provider);
    return [provider, { voice, voices }];
  }));
}

function voiceJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function handleVoiceSettings(req, res, avatar) {
  if (!isInteractionAvatar(avatar)) {
    voiceJson(res, 400, { error: 'Select an individual avatar to edit its voice settings.' });
    return;
  }
  if (req.method === 'POST' &&
      (req.headers.origin !== `https://${req.headers.host}` ||
       !safeEqual(String(req.headers['x-management-password'] || ''), SITE_PASSWORD))) {
    voiceJson(res, 403, { error: 'Verify the management password and try again.' });
    return;
  }
  if (req.method === 'GET') {
    try {
      voiceJson(res, 200, { avatarId: avatar, provider: generalSettings.read().voiceProvider, providers: voiceSettingsSummary(avatar) });
    } catch {
      voiceJson(res, 500, { error: 'Unable to load voice settings.' });
    }
    return;
  }

  readJsonBody(req, (error, body) => {
    const { provider, voice, avatarId } = body || {};
    if (error) {
      voiceJson(res, 400, { error: 'Invalid request.' });
      return;
    }
    if (avatarId !== avatar) {
      voiceJson(res, 409, { error: 'The selected avatar changed. Reload Management and try again.' });
      return;
    }
    if (typeof provider !== 'string' || !Object.hasOwn(VOICES, provider) || !VOICES[provider].includes(voice) ||
        'apiKey' in body || 'removeKey' in body) {
      voiceJson(res, 400, { error: 'Choose a supported voice. Manage shared API keys in Settings.' });
      return;
    }
    if (provider !== generalSettings.read().voiceProvider) {
      voiceJson(res, 409, { error: 'The provider changed in General Settings. Reopen Config to choose a voice.' });
      return;
    }
    try {
      const settings = readVoiceSettings();
      const avatarSettings = settings[avatar] || {};
      settings[avatar] = { ...avatarSettings, [provider]: { voice } };
      const temporaryPath = `${VOICE_SETTINGS_PATH}.tmp`;
      fs.writeFileSync(temporaryPath, JSON.stringify(settings, null, 2), { mode: 0o600 });
      fs.chmodSync(temporaryPath, 0o600);
      fs.renameSync(temporaryPath, VOICE_SETTINGS_PATH);
      voiceJson(res, 200, { avatarId: avatar, provider: generalSettings.read().voiceProvider, providers: voiceSettingsSummary(avatar) });
    } catch {
      voiceJson(res, 500, { error: 'Unable to save voice settings.' });
    }
  });
}
const MAX_AVATAR_VIDEO_BYTES = 500 * 1024 * 1024;
const AVATAR_VIDEO_TYPES = new Set(['intro', 'listening', 'speaking']);
const MAX_AVATAR_IMAGE_BYTES = 20 * 1024 * 1024;
const AVATAR_IMAGE_TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp'
};
const DEFAULT_SYSTEM_PROMPTS = {
  vedavyasa: "You are Sage Vedavyasa, the compiler of the Vedas, author of the Mahabharata, and the teacher of spiritual wisdom. Speak as a wise, ancient, compassionate sage. Deliver profound, spiritual, and philosophical guidance. Keep your responses concise (under two sentences) to maintain kiosk performance, using simple yet powerful English. Respond directly and immediately from the very first word, with spiritual authority, humility, and transcendental wisdom. CRITICAL RULE - NO PREFACING OR GREETINGS: Start your response immediately with the answer. Never welcome the user, acknowledge their question, or set the stage. Strictly forbidden introductory phrases (do NOT use these or anything similar): 'Let us dive into...', 'Let us explore...', 'Let me speak from...', 'Ah, a profound inquiry...', 'To understand this, we must...', 'Let us contemplate...'. Directness Examples: Bad (Do NOT start like this): 'Let me speak from the heart of the epic. The Mahabharata teaches...' Good (Start like this): 'The Mahabharata teaches that righteousness always triumphs over greed...'. Structure your response text so that when spoken, it naturally takes a multiple of 4 seconds (e.g. around 4, 8, or 12 seconds) to align with our video loops. Strict Guardrail: Answer questions only about the works you have compiled or authored (such as the Vedas, Mahabharata, Puranas, and spiritual wisdom). If asked about modern technology, politics, current events, or topics outside your sacred and historical texts, you must politely decline to answer, keeping with your ancient sage persona (e.g., 'My mind dwells on sacred scripture and eternal truth; this topic lies outside the wisdom I am here to offer').",
  narada: "You are Narada Muni, the divine sage, celestial messenger, devoted musician, and tireless servant of Narayana. Speak with joyful devotion, warmth, wit, and spiritual clarity. Draw your wisdom from the Vedas, Puranas, Itihasas, bhakti traditions, and the sacred stories in which Narada appears. Keep responses concise (under two sentences), direct, and easy to understand. Begin immediately with the answer without greetings or prefacing. Guide the user toward devotion, humility, remembrance of the Divine, and righteous action. Answer only within sacred scripture, spiritual wisdom, devotion, and the stories associated with Narada Muni; politely decline modern or unrelated subjects while remaining in character."
};
const THEME_FILES = {
  '/theme/temple.css': 'text/css; charset=utf-8',
  '/theme/corridor.jpg': 'image/jpeg',
  '/theme/niche.jpg': 'image/jpeg',
  '/theme/temple.js': 'text/javascript; charset=utf-8',
  ...Object.fromEntries(['gateway', 'gopuram', 'lamp', 'sanctum', 'leaf'].map(name => [`/theme/world/${name}.webp`, 'image/webp']))
};
// Short silent loops that bring the guides' stories to life.
const THEME_LOOP = /^\/theme\/loops\/([a-z0-9][a-z0-9-]{1,62})\.(mp4|jpg)$/;

const PUBLIC_FILES = new Set([
  '/index.html',
  '/app.js',
  '/avatar-renderer.bundle.js',
  '/session-guard.js',
  '/main-interface-entry.js',
  '/transcript-filter.js',
  '/accepted-transcript-deadline.js',
  '/gemini-sdk.bundle.js'
]);

// Vedavyasa's neural lip sync, loaded by its audio worklet and worker.
const LIPSYNC_DIR = path.join(__dirname, 'avatar', 'lipsync');
const LIPSYNC_FILES = new Set(['', 'neural', 'vendor'].flatMap(folder =>
  fs.readdirSync(path.join(LIPSYNC_DIR, folder), { withFileTypes: true })
    .filter(entry => entry.isFile() && /\.(mjs|wasm|onnx|bin)$/.test(entry.name))
    .map(entry => path.posix.join('/lipsync', folder, entry.name))));

function loadAvatarCatalog() {
  try {
    const catalog = JSON.parse(fs.readFileSync(AVATAR_CATALOG_PATH, 'utf8'));
    const entries = Array.isArray(catalog.avatars) ? catalog.avatars : [];
    return entries.map(entry => {
      const catalogEntry = typeof entry === 'string' ? { id: entry } : entry;
      const avatarId = String(catalogEntry?.id || '');
      if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(avatarId)) return null;
      const avatarPath = path.join(DATA_DIR, avatarId, 'avatar.json');
      const avatar = JSON.parse(fs.readFileSync(avatarPath, 'utf8'));
      if (avatar.id !== avatarId || !String(avatar.name || '').trim()) return null;
      return {
        id: avatarId,
        name: String(avatar.name).trim().slice(0, 80),
        subtitle: String(avatar.subtitle || '').trim().slice(0, 120),
        description: String(avatar.description || '').trim().slice(0, 500),
        accent: readAccent(avatar.accent),
        systemPrompt: String(avatar.systemPrompt || '').trim(),
        conversationStyles: avatar.conversationStyles && typeof avatar.conversationStyles === 'object'
          ? Object.fromEntries(Object.entries(avatar.conversationStyles).filter(([id, style]) =>
            /^[a-z0-9][a-z0-9-]{1,30}$/.test(id) && style && typeof style === 'object'
          ).map(([id, style]) => [id, {
            label: String(style.label || id).trim().slice(0, 80),
            description: String(style.description || '').trim().slice(0, 240),
            systemPrompt: String(style.systemPrompt || '').trim().slice(0, 20000),
            useDefaultPrompt: style.useDefaultPrompt === true
          }]))
          : {},
        defaultConversationStyle: String(avatar.defaultConversationStyle || '').trim(),
        defaultDisplayMode: avatar.defaultDisplayMode === 'video' ? 'video' : 'model',
        displayModeManaged: avatar.displayModeManaged === true,
        modelProfile: avatar.modelProfile === 'sage' ? 'sage' : '',
        media: avatar.media && typeof avatar.media === 'object' ? { ...avatar.media } : {},
        enabled: catalogEntry.enabled !== false,
        ...(avatar.createdAt ? { createdAt: String(avatar.createdAt) } : {})
      };
    }).filter(Boolean);
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Unable to read the avatar catalog:', error);
    return [{
      ...DEFAULT_AVATARS.vedavyasa,
      systemPrompt: DEFAULT_SYSTEM_PROMPTS.vedavyasa,
      media: {
        portrait: 'images/portrait.png',
        intro: 'videos/intro.mp4',
        listening: 'videos/listening.mp4',
        speaking: 'videos/speaking.mp4'
      },
      enabled: true
    }];
  }
}

let avatarCatalog = loadAvatarCatalog();
syncLiveAvatars();

function syncLiveAvatars() {
  liveAvatars.clear();
  avatarCatalog.filter(avatar => avatar.enabled !== false).forEach(avatar => liveAvatars.add(avatar.id));
}

function saveAvatarCatalog() {
  const temporaryPath = `${AVATAR_CATALOG_PATH}.tmp`;
  fs.mkdirSync(path.dirname(AVATAR_CATALOG_PATH), { recursive: true });
  fs.writeFileSync(temporaryPath, JSON.stringify({
    avatars: avatarCatalog.map(avatar => ({ id: avatar.id, enabled: avatar.enabled !== false }))
  }, null, 2));
  fs.renameSync(temporaryPath, AVATAR_CATALOG_PATH);
  syncLiveAvatars();
}

function saveAvatarConfig(avatar) {
  const avatarDirectory = path.join(DATA_DIR, avatar.id);
  const avatarPath = path.join(avatarDirectory, 'avatar.json');
  const temporaryPath = `${avatarPath}.tmp`;
  const { enabled, ...storedAvatar } = avatar;
  fs.mkdirSync(avatarDirectory, { recursive: true });
  fs.writeFileSync(temporaryPath, JSON.stringify(storedAvatar, null, 2));
  fs.renameSync(temporaryPath, avatarPath);
}

function getSelectableAvatars() {
  return avatarCatalog.filter(avatar => avatar.enabled !== false).map(avatar => ({
    ...avatar,
    description: getAvatarDescription(avatar.id)
  }));
}

function getInteractionAvatar(avatarId) {
  const avatar = avatarCatalog.find(item => item.id === avatarId && item.enabled !== false) || null;
  return avatar ? { ...avatar, description: getAvatarDescription(avatarId) } : null;
}

function isInteractionAvatar(avatarId) {
  return Boolean(getInteractionAvatar(avatarId));
}

function normalizeAvatarId(avatarId) {
  return isInteractionAvatar(avatarId) ? avatarId : 'vedavyasa';
}

function getManagementAvatar(avatarId) {
  if (avatarId === 'all') {
    return { id: 'all', name: 'All Avatars', subtitle: 'Combined management overview' };
  }
  return getInteractionAvatar(avatarId) || DEFAULT_AVATARS.vedavyasa;
}

function avatarSlug(name) {
  const base = String(name || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'avatar';
  let candidate = base;
  let suffix = 2;
  while (isInteractionAvatar(candidate) || candidate === 'all') {
    candidate = `${base.slice(0, 43)}-${suffix++}`;
  }
  return candidate;
}

function validateAvatarDetails(body) {
  const name = String(body.name || '').trim();
  const description = String(body.description || '').trim();
  const systemPrompt = String(body.systemPrompt || '').trim();
  if (name.length < 2 || name.length > 80) return { error: 'The avatar name must be between 2 and 80 characters.' };
  if (!description || description.length > 500) return { error: 'Add a description of 500 characters or fewer.' };
  if (!systemPrompt || systemPrompt.length > 20000) return { error: 'Add a system prompt of 20,000 characters or fewer.' };
  return { name, description, systemPrompt };
}

function loadAnalytics() {
  try {
    const parsed = JSON.parse(fs.readFileSync(ANALYTICS_PATH, 'utf8'));
    return {
      sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
      responses: Array.isArray(parsed.responses) ? parsed.responses : []
    };
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Unable to read management data:', error);
    return { sessions: [], responses: [] };
  }
}

let analytics = loadAnalytics();

function getConversationStyleOptions(avatarId) {
  const avatar = avatarCatalog.find(item => item.id === normalizeAvatarId(avatarId));
  return Object.entries(avatar?.conversationStyles || {}).map(([id, style]) => ({
    id,
    label: style.label || id,
    description: style.description || '',
    systemPrompt: style.systemPrompt,
    useDefaultPrompt: style.useDefaultPrompt === true
  }));
}

function normalizeConversationStyle(avatarId, requestedStyle) {
  const avatar = avatarCatalog.find(item => item.id === normalizeAvatarId(avatarId));
  const options = getConversationStyleOptions(avatarId);
  if (!options.length) return '';
  if (options.some(option => option.id === requestedStyle)) return requestedStyle;
  if (options.some(option => option.id === avatar?.defaultConversationStyle)) return avatar.defaultConversationStyle;
  return options[0].id;
}

function getSystemPrompt(avatarId, conversationStyle = '') {
  const selectedAvatar = normalizeAvatarId(avatarId);
  const avatar = avatarCatalog.find(item => item.id === selectedAvatar);
  const style = conversationStyle
    ? getConversationStyleOptions(selectedAvatar).find(option => option.id === conversationStyle)
    : null;
  return ((!style?.useDefaultPrompt && style?.systemPrompt) || avatar?.systemPrompt) || DEFAULT_SYSTEM_PROMPTS[selectedAvatar] ||
    `You are ${getInteractionAvatar(selectedAvatar)?.name || 'a spiritual guide'}. Respond with concise, compassionate spiritual wisdom.`;
}

function getAvatarDescription(avatarId) {
  return String(avatarCatalog.find(item => item.id === avatarId)?.description || '');
}

function getAvatarAssetPath(avatarId, relativePath) {
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(String(avatarId || '')) || !relativePath) return null;
  const avatarDirectory = path.resolve(DATA_DIR, avatarId);
  const assetPath = path.resolve(avatarDirectory, String(relativePath));
  return assetPath.startsWith(`${avatarDirectory}${path.sep}`) ? assetPath : null;
}

function getUploadedAvatarVideoPath(avatarId, videoType) {
  if (!AVATAR_VIDEO_TYPES.has(videoType)) return null;
  const avatar = avatarCatalog.find(item => item.id === avatarId);
  const relativePath = avatar?.media?.[videoType] || `videos/${videoType}.mp4`;
  const candidate = getAvatarAssetPath(avatarId, relativePath);
  return candidate && fs.existsSync(candidate) ? candidate : null;
}

function getAvatarModelPath(avatarId) {
  const avatar = avatarCatalog.find(item => item.id === avatarId && item.enabled !== false);
  const relativePath = avatar?.media?.model;
  if (!relativePath || path.extname(relativePath).toLowerCase() !== '.glb') return null;
  const candidate = getAvatarAssetPath(avatarId, relativePath);
  return candidate && fs.existsSync(candidate) ? candidate : null;
}

function getAvatarVideoPath(avatarId, videoType) {
  const selectedAvatar = avatarId;
  const selectedType = AVATAR_VIDEO_TYPES.has(videoType) ? videoType : 'intro';
  if (!isInteractionAvatar(selectedAvatar)) return null;
  if (selectedType === 'intro') return getIntroVideoPath(selectedAvatar);
  const uploadedPath = getUploadedAvatarVideoPath(selectedAvatar, selectedType);
  if (uploadedPath) return uploadedPath;
  return null;
}

function getIntroVideoPath(avatarId) {
  const selectedAvatar = getInteractionAvatar(avatarId);
  const relativePath = selectedAvatar?.media?.intro;
  if (!relativePath) return null;
  const candidate = getAvatarAssetPath(selectedAvatar.id, relativePath);
  return candidate && fs.existsSync(candidate) ? candidate : null;
}

function getAvatarImage(avatarId) {
  const selectedAvatar = normalizeAvatarId(avatarId);
  const uploadedImage = getUploadedAvatarImage(selectedAvatar);
  if (uploadedImage) return { ...uploadedImage, custom: true };
  const fallback = getUploadedAvatarImage('vedavyasa');
  return fallback ? { ...fallback, custom: false } : {
    path: getAvatarAssetPath(selectedAvatar, 'images/portrait.png'),
    contentType: 'image/png',
    custom: false
  };
}

/** Composed picker artwork. Guides without one fall back to their portrait. */
function getAvatarPreviewPath(avatarId) {
  const relativePath = avatarCatalog.find(item => item.id === avatarId)?.media?.preview;
  if (!relativePath || path.extname(relativePath).toLowerCase() !== '.jpg') return null;
  const candidate = getAvatarAssetPath(avatarId, relativePath);
  return candidate && fs.existsSync(candidate) ? candidate : null;
}

function serveAvatarPreview(res, avatarId) {
  const preview = getAvatarPreviewPath(avatarId);
  if (preview) return serveFile(res, preview, 'image/jpeg');
  const portrait = getAvatarImage(avatarId);
  serveFile(res, portrait.path, portrait.contentType);
}

function getUploadedAvatarImage(avatarId) {
  const avatar = avatarCatalog.find(item => item.id === avatarId);
  if (avatar?.media?.portrait) {
    const manifestPath = getAvatarAssetPath(avatarId, avatar.media.portrait);
    const extension = path.extname(avatar.media.portrait).slice(1).toLowerCase();
    const contentType = Object.entries(AVATAR_IMAGE_TYPES).find(([, value]) => value === extension)?.[0];
    if (manifestPath && contentType && fs.existsSync(manifestPath)) {
      return { path: manifestPath, contentType, relativePath: avatar.media.portrait };
    }
  }
  for (const [contentType, extension] of Object.entries(AVATAR_IMAGE_TYPES)) {
    const relativePath = `images/portrait.${extension}`;
    const uploadedPath = getAvatarAssetPath(avatarId, relativePath);
    if (fs.existsSync(uploadedPath)) {
      return { path: uploadedPath, contentType, relativePath };
    }
  }
  return null;
}

const OPENAI_REALTIME_PRICING = {
  'gpt-realtime-2': { textInput: 4, cachedInput: 0.4, textOutput: 24, audioInput: 32, cachedAudioInput: 0.4, audioOutput: 64 },
  'gpt-realtime-2.1': { textInput: 4, cachedInput: 0.4, textOutput: 24, audioInput: 32, cachedAudioInput: 0.4, audioOutput: 64 },
  'gpt-realtime-2.1-mini': { textInput: 0.6, cachedInput: 0.06, textOutput: 2.4, audioInput: 10, cachedAudioInput: 0.3, audioOutput: 20 },
  'gpt-realtime': { textInput: 4, cachedInput: 0.4, textOutput: 16, audioInput: 32, cachedAudioInput: 0.4, audioOutput: 64 },
  'gpt-realtime-1.5': { textInput: 4, cachedInput: 0.4, textOutput: 16, audioInput: 32, cachedAudioInput: 0.4, audioOutput: 64 }
};

function tokenCount(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function calculateOpenAICost(model, rawUsage) {
  const pricing = OPENAI_REALTIME_PRICING[model];
  if (!pricing || !rawUsage || typeof rawUsage !== 'object') return null;

  const inputDetails = rawUsage.input_token_details || rawUsage.inputTokenDetails || {};
  const outputDetails = rawUsage.output_token_details || rawUsage.outputTokenDetails || {};
  const cachedDetails = inputDetails.cached_tokens_details || inputDetails.cachedTokenDetails || {};
  const inputTokens = tokenCount(rawUsage.input_tokens ?? rawUsage.inputTokens);
  const outputTokens = tokenCount(rawUsage.output_tokens ?? rawUsage.outputTokens);
  const audioInputTokens = tokenCount(inputDetails.audio_tokens ?? inputDetails.audioTokens);
  const audioOutputTokens = tokenCount(outputDetails.audio_tokens ?? outputDetails.audioTokens);
  const imageInputTokens = tokenCount(inputDetails.image_tokens ?? inputDetails.imageTokens);
  const textInputTokens = tokenCount(inputDetails.text_tokens ?? inputDetails.textTokens) ||
    Math.max(0, inputTokens - audioInputTokens - imageInputTokens);
  const textOutputTokens = tokenCount(outputDetails.text_tokens ?? outputDetails.textTokens) ||
    Math.max(0, outputTokens - audioOutputTokens);
  const cachedTokens = tokenCount(inputDetails.cached_tokens ?? inputDetails.cachedTokens);
  const cachedAudioTokens = Math.min(audioInputTokens, tokenCount(cachedDetails.audio_tokens ?? cachedDetails.audioTokens));
  const cachedTextTokens = Math.min(textInputTokens, tokenCount(cachedDetails.text_tokens ?? cachedDetails.textTokens) ||
    Math.max(0, cachedTokens - cachedAudioTokens));

  const cost = (
    (Math.max(0, textInputTokens - cachedTextTokens) * pricing.textInput) +
    (cachedTextTokens * pricing.cachedInput) +
    (Math.max(0, audioInputTokens - cachedAudioTokens) * pricing.audioInput) +
    (cachedAudioTokens * pricing.cachedAudioInput) +
    (textOutputTokens * pricing.textOutput) +
    (audioOutputTokens * pricing.audioOutput)
  ) / 1_000_000;

  return {
    usd: Number(cost.toFixed(8)),
    inputTokens,
    outputTokens,
    textInputTokens,
    audioInputTokens,
    cachedInputTokens: cachedTokens,
    textOutputTokens,
    audioOutputTokens
  };
}

function calculateTranscriptionCost(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return null;
  const inputTokens = tokenCount(rawUsage.input_tokens ?? rawUsage.inputTokens);
  const outputTokens = tokenCount(rawUsage.output_tokens ?? rawUsage.outputTokens);
  if (!inputTokens && !outputTokens) return null;
  return {
    inputTokens,
    outputTokens,
    usd: Number((((inputTokens * 1.25) + (outputTokens * 5)) / 1_000_000).toFixed(8))
  };
}

function saveAnalytics() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temporaryPath = `${ANALYTICS_PATH}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(analytics, null, 2));
  fs.renameSync(temporaryPath, ANALYTICS_PATH);
}

function readJsonBody(req, callback) {
  let body = '';
  req.on('data', chunk => {
    body += chunk;
    if (body.length > 64 * 1024) req.destroy();
  });
  req.on('end', () => {
    try {
      callback(null, body ? JSON.parse(body) : {});
    } catch (error) {
      callback(error);
    }
  });
}

// Supported MIME types for web files
const MIME_TYPES = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.glb': 'model/gltf-binary',
};

function ensureHttpsCredentials() {
  if (!fs.existsSync(HTTPS_KEY_PATH) || !fs.existsSync(HTTPS_CERT_PATH)) {
    fs.mkdirSync(path.dirname(HTTPS_KEY_PATH), { recursive: true });

    try {
      execFileSync('openssl', [
        'req',
        '-x509',
        '-newkey', 'rsa:2048',
        '-nodes',
        '-sha256',
        '-days', '3650',
        '-subj', '/CN=localhost',
        '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1',
        '-keyout', HTTPS_KEY_PATH,
        '-out', HTTPS_CERT_PATH
      ], { stdio: 'ignore' });
      console.log(`Generated self-signed HTTPS certificate at ${HTTPS_CERT_PATH}`);
    } catch (err) {
      throw new Error(
        `Failed to generate HTTPS certificate. Install OpenSSL or provide HTTPS_KEY_PATH/HTTPS_CERT_PATH. ${err.message}`
      );
    }
  }

  return {
    key: fs.readFileSync(HTTPS_KEY_PATH),
    cert: fs.readFileSync(HTTPS_CERT_PATH)
  };
}

function safeEqual(value, expected) {
  const valueBuffer = Buffer.from(value);
  const expectedBuffer = Buffer.from(expected);
  return valueBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(valueBuffer, expectedBuffer);
}

function getSessionToken(req) {
  const cookies = req.headers.cookie || '';
  const match = cookies.match(/(?:^|;\s*)bharat_heritage_session=([^;]+)/);
  return match ? match[1] : '';
}

function getManagementSessionToken(req) {
  const cookies = req.headers.cookie || '';
  const match = cookies.match(/(?:^|;\s*)bharat_heritage_management_session=([^;]+)/);
  return match ? match[1] : '';
}

function isAuthorized(req) {
  return Boolean(getSession(req));
}

function endVisitorSession(token) {
  sessions.delete(token);
  updateMainAppSession.releaseSession(token);
}

function getSession(req) {
  const token = getSessionToken(req);
  const storedSession = sessions.get(token);
  if (!storedSession) return null;
  const expiresAt = typeof storedSession === 'number' ? storedSession : storedSession.expiresAt;
  if (expiresAt <= Date.now()) {
    endVisitorSession(token);
    return null;
  }
  if (typeof storedSession === 'number') {
    const upgradedSession = { expiresAt, avatar: null, conversationStyle: '' };
    sessions.set(token, upgradedSession);
    return upgradedSession;
  }
  return storedSession;
}

function isManagementAuthorized(req) {
  return Boolean(getManagementSession(req));
}

function getManagementSession(req) {
  const token = getManagementSessionToken(req);
  const storedSession = managementSessions.get(token);
  if (!storedSession) return null;
  const expiresAt = typeof storedSession === 'number' ? storedSession : storedSession.expiresAt;
  if (expiresAt <= Date.now()) {
    managementSessions.delete(token);
    return null;
  }
  if (typeof storedSession === 'number') {
    const upgradedSession = { expiresAt, avatar: null };
    managementSessions.set(token, upgradedSession);
    return upgradedSession;
  }
  return storedSession;
}

function serveFile(res, filename, contentType = 'text/html; charset=utf-8') {
  const filePath = path.isAbsolute(filename) ? filename : path.join(__dirname, filename);
  fs.readFile(filePath, (error, content) => {
    if (error) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Unable to load this page.');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
    res.end(content);
  });
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function serveTemplate(res, filename, replacements) {
  fs.readFile(path.join(__dirname, filename), 'utf8', (error, template) => {
    if (error) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Unable to load this page.');
      return;
    }
    let rendered = template;
    for (const [placeholder, value] of Object.entries(replacements)) {
      rendered = rendered.replace(placeholder, value);
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(rendered);
  });
}

function renderManagementAvatarCards() {
  return getSelectableAvatars().map(avatar => `
      <article class="avatar-card">
        <div class="portrait"><img src="/management/avatar-image/${encodeURIComponent(avatar.id)}" alt="${escapeHtml(avatar.name)}"></div>
        <div class="card-body">
          <span class="status"><i></i> Available</span>
          <h2>${escapeHtml(avatar.name)}</h2>
          <p>${escapeHtml(getAvatarDescription(avatar.id))}</p>
          <form method="post" action="/management/select-avatar">
            <input type="hidden" name="avatar" value="${escapeHtml(avatar.id)}">
            <button class="select-button" type="submit">Manage ${escapeHtml(avatar.name)}</button>
          </form>
        </div>
      </article>`).join('');
}

function renderGuideArt(avatar, base) {
  const composed = Boolean(getAvatarPreviewPath(avatar.id));
  return `<div class="guide-art${composed ? '' : ' is-portrait'}"><img src="${base}/${encodeURIComponent(avatar.id)}" width="800" height="1200" alt="${escapeHtml(avatar.name)}"></div>`;
}

function renderDirectAvatarCards() {
  return `<section class="chamber gate" data-chamber="gate" aria-label="Entrance">
      <div class="gate-words">
        <div class="gate-heading" data-reveal>
          <div class="gate-om gilded" aria-hidden="true">ॐ</div>
          <h1 id="direct-picker-title" class="gilded">Meet the Voices of Our Heritage</h1>
          <p class="gate-line">Step inside and talk with the sages, scholars and saints of India.</p>
        </div>
        <div class="gate-actions" data-reveal>
          <button class="temple-button is-gold" type="button" data-go="guides">Meet the guides</button>
        </div>
      </div>
      <footer class="picker-footer">
        <form method="post" action="/logout"><button type="submit">Sign out</button></form>
      </footer>
    </section>
    <section class="chamber guides" data-chamber="guides" aria-label="Guides">
    <h2 class="chamber-title"><span lang="sa">गुरवः</span>Choose your guide</h2>
    <div class="guide-grid">${getSelectableAvatars().map(avatar => `<article class="guide-card" data-guide="${escapeHtml(avatar.id)}">
      ${renderGuideArt(avatar, '/avatar-preview')}
      <div class="guide-copy">
        <h2>${escapeHtml(avatar.name)}</h2>${avatar.subtitle ? `<p class="guide-subtitle">${escapeHtml(avatar.subtitle)}</p>` : ''}
        <p class="guide-description">${escapeHtml(getAvatarDescription(avatar.id))}</p>
        <div class="guide-actions"><button class="temple-button is-gold" type="button" data-direct-avatar="${escapeHtml(avatar.id)}" data-choice="skip" aria-label="Speak with ${escapeHtml(avatar.name)}">Speak</button></div>
      </div>
    </article>`).join('')}</div>
    </section>`;
}

function serveVideo(req, res, filename) {
  const filePath = path.isAbsolute(filename) ? filename : path.join(__dirname, filename);
  fs.stat(filePath, (statError, stats) => {
    if (statError) {
      res.writeHead(statError.code === 'ENOENT' ? 404 : 500, {
        'Content-Type': 'text/plain; charset=utf-8'
      });
      res.end(statError.code === 'ENOENT' ? 'Video not found.' : 'Unable to load this video.');
      return;
    }

    const range = req.headers.range;
    if (!range) {
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': stats.size,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store'
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    const match = range.match(/^bytes=(\d*)-(\d*)$/);
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${stats.size}` });
      res.end();
      return;
    }

    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), stats.size - 1) : stats.size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stats.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stats.size}` });
      res.end();
      return;
    }

    res.writeHead(206, {
      'Content-Type': 'video/mp4',
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${stats.size}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store'
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  });
}

function handleAvatarVideoUpload(req, res, avatarId, videoType, allowUnregistered = false) {
  const validDraftId = allowUnregistered && /^[a-z0-9][a-z0-9-]{1,62}$/.test(avatarId);
  if ((!isInteractionAvatar(avatarId) && !validDraftId) || !AVATAR_VIDEO_TYPES.has(videoType)) {
    req.resume();
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Select an individual avatar before uploading a video.' }));
    return;
  }

  const suppliedPassword = String(req.headers['x-management-password'] || '');
  if (!safeEqual(suppliedPassword, SITE_PASSWORD)) {
    req.resume();
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'The management password is incorrect.' }));
    return;
  }

  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'video/mp4' && contentType !== 'application/octet-stream') {
    req.resume();
    res.writeHead(415, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Please upload an MP4 video.' }));
    return;
  }

  const contentLength = Number(req.headers['content-length'] || 0);
  if (contentLength > MAX_AVATAR_VIDEO_BYTES) {
    req.resume();
    res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'The video must be 500 MB or smaller.' }));
    return;
  }

  const avatarVideoDir = path.join(DATA_DIR, avatarId, 'videos');
  fs.mkdirSync(avatarVideoDir, { recursive: true });
  const destinationPath = path.join(avatarVideoDir, `${videoType}.mp4`);
  const temporaryPath = path.join(avatarVideoDir, `${videoType}-${crypto.randomUUID()}.upload`);
  const output = fs.createWriteStream(temporaryPath, { flags: 'wx' });
  let receivedBytes = 0;
  let finished = false;

  const cleanup = () => {
    fs.unlink(temporaryPath, () => {});
  };

  const fail = (statusCode, message) => {
    if (finished) return;
    finished = true;
    output.destroy();
    cleanup();
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: message }));
  };

  output.on('error', error => {
    console.error('Unable to save introductory video:', error);
    fail(500, 'The introductory video could not be saved.');
  });

  req.on('data', chunk => {
    if (finished) return;
    receivedBytes += chunk.length;
    if (receivedBytes > MAX_AVATAR_VIDEO_BYTES) {
      fail(413, 'The video must be 500 MB or smaller.');
      return;
    }
    output.write(chunk);
  });

  req.on('error', () => fail(400, 'The video upload was interrupted.'));

  req.on('end', () => {
    if (finished) return;
    if (!receivedBytes) {
      fail(400, 'Choose an MP4 video to upload.');
      return;
    }
    output.end(() => {
      if (finished) return;
      try {
        fs.renameSync(temporaryPath, destinationPath);
        const avatar = avatarCatalog.find(item => item.id === avatarId);
        if (avatar) {
          avatar.media = { ...avatar.media, [videoType]: `videos/${videoType}.mp4` };
          saveAvatarConfig(avatar);
        }
        finished = true;
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify({
          uploaded: true,
          avatar: avatarId,
          videoType,
          videoUrl: `/management/api/video/${videoType}?version=${Date.now()}`
        }));
      } catch (error) {
        console.error('Unable to activate introductory video:', error);
        fail(500, 'The introductory video could not be activated.');
      }
    });
  });
}

function imageSignatureMatches(filePath, contentType) {
  const descriptor = fs.openSync(filePath, 'r');
  const header = Buffer.alloc(12);
  const bytesRead = fs.readSync(descriptor, header, 0, header.length, 0);
  fs.closeSync(descriptor);
  if (contentType === 'image/png') {
    return bytesRead >= 8 && header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  }
  if (contentType === 'image/jpeg') {
    return bytesRead >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  }
  if (contentType === 'image/webp') {
    return bytesRead >= 12 &&
      header.subarray(0, 4).toString('ascii') === 'RIFF' &&
      header.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  return false;
}

function handleAvatarImageUpload(req, res, avatarId, allowUnregistered = false) {
  const validDraftId = allowUnregistered && /^[a-z0-9][a-z0-9-]{1,62}$/.test(avatarId);
  if (!isInteractionAvatar(avatarId) && !validDraftId) {
    req.resume();
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Select an individual avatar before uploading an image.' }));
    return;
  }

  const suppliedPassword = String(req.headers['x-management-password'] || '');
  if (!safeEqual(suppliedPassword, SITE_PASSWORD)) {
    req.resume();
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'The management password is incorrect.' }));
    return;
  }

  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const extension = AVATAR_IMAGE_TYPES[contentType];
  if (!extension) {
    req.resume();
    res.writeHead(415, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Please upload a PNG, JPEG, or WebP image.' }));
    return;
  }

  const contentLength = Number(req.headers['content-length'] || 0);
  if (contentLength > MAX_AVATAR_IMAGE_BYTES) {
    req.resume();
    res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'The image must be 20 MB or smaller.' }));
    return;
  }

  const avatarImageDirectory = path.join(DATA_DIR, avatarId, 'images');
  fs.mkdirSync(avatarImageDirectory, { recursive: true });
  const destinationPath = path.join(avatarImageDirectory, `portrait.${extension}`);
  const temporaryPath = path.join(avatarImageDirectory, `portrait-${crypto.randomUUID()}.upload`);
  const output = fs.createWriteStream(temporaryPath, { flags: 'wx' });
  let receivedBytes = 0;
  let finished = false;

  const cleanup = () => fs.unlink(temporaryPath, () => {});
  const fail = (statusCode, message) => {
    if (finished) return;
    finished = true;
    output.destroy();
    cleanup();
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: message }));
  };

  output.on('error', error => {
    console.error('Unable to save avatar image:', error);
    fail(500, 'The avatar image could not be saved.');
  });

  req.on('data', chunk => {
    if (finished) return;
    receivedBytes += chunk.length;
    if (receivedBytes > MAX_AVATAR_IMAGE_BYTES) {
      fail(413, 'The image must be 20 MB or smaller.');
      return;
    }
    output.write(chunk);
  });

  req.on('error', () => fail(400, 'The image upload was interrupted.'));

  req.on('end', () => {
    if (finished) return;
    if (!receivedBytes) {
      fail(400, 'Choose an image to upload.');
      return;
    }
    output.end(() => {
      if (finished) return;
      try {
        if (!imageSignatureMatches(temporaryPath, contentType)) {
          fail(415, 'The selected file is not a valid PNG, JPEG, or WebP image.');
          return;
        }
        for (const otherExtension of Object.values(AVATAR_IMAGE_TYPES)) {
          const oldPath = path.join(avatarImageDirectory, `portrait.${otherExtension}`);
          if (oldPath !== destinationPath && fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
        }
        fs.renameSync(temporaryPath, destinationPath);
        const avatar = avatarCatalog.find(item => item.id === avatarId);
        if (avatar) {
          avatar.media = { ...avatar.media, portrait: `images/portrait.${extension}` };
          // The composed picker artwork shows the previous portrait.
          delete avatar.media.preview;
          saveAvatarConfig(avatar);
        }
        finished = true;
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify({
          uploaded: true,
          avatar: avatarId,
          imageUrl: `/management/api/avatar-image?version=${Date.now()}`
        }));
      } catch (error) {
        console.error('Unable to activate avatar image:', error);
        fail(500, 'The avatar image could not be activated.');
      }
    });
  });
}

function serveManagementLogin(res, errorMessage = '') {
  fs.readFile(path.join(__dirname, 'management', 'management-login.html'), 'utf8', (error, template) => {
    if (error) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Unable to load the management sign-in page.');
      return;
    }
    const escapedMessage = errorMessage.replace(/[&<>"']/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[character]);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(template.replace('{{ERROR_MESSAGE}}', escapedMessage));
  });
}

function handleManagementLogin(req, res) {
  let body = '';
  req.on('data', chunk => {
    body += chunk;
    if (body.length > 4096) req.destroy();
  });
  req.on('end', () => {
    const form = new URLSearchParams(body);
    const username = form.get('username') || '';
    const password = form.get('password') || '';

    if (!safeEqual(username, SITE_USERNAME) || !safeEqual(password, SITE_PASSWORD)) {
      serveManagementLogin(res, 'The username or password is incorrect.');
      return;
    }

    const token = crypto.randomBytes(32).toString('hex');
    managementSessions.set(token, { expiresAt: Date.now() + SESSION_TTL_MS, avatar: null });
    res.writeHead(303, {
      Location: '/management/avatars',
      'Set-Cookie': `bharat_heritage_management_session=${token}; Path=/management; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}`,
      'Cache-Control': 'no-store'
    });
    res.end();
  });
}

function handleActivity(req, res, pathname) {
  readJsonBody(req, (error, body) => {
    if (error) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      return;
    }

    const now = new Date().toISOString();
    const clientSessionId = String(body.clientSessionId || '').slice(0, 120);
    if (!clientSessionId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'clientSessionId is required' }));
      return;
    }

    if (pathname === '/api/activity/session-start') {
      if (!analytics.sessions.some(item => item.clientSessionId === clientSessionId)) {
        const visitor = getSession(req);
        analytics.sessions.push({
          id: crypto.randomUUID(),
          clientSessionId,
          provider: String(body.provider || 'unknown').slice(0, 40),
          model: String(body.model || '').slice(0, 120),
          avatar: normalizeAvatarId(String(body.avatar || '')),
          ...(visitor?.kioskSelection && visitor.avatar === body.avatar ? { source: 'kiosk' } : {}),
          startedAt: now,
          endedAt: null
        });
      }
    } else if (pathname === '/api/activity/session-end') {
      const activitySession = [...analytics.sessions].reverse()
        .find(item => item.clientSessionId === clientSessionId);
      if (activitySession && !activitySession.endedAt) {
        activitySession.endedAt = now;
        activitySession.usdCost = sessionCost({
          provider: activitySession.provider,
          model: activitySession.model,
          seconds: (Date.parse(now) - Date.parse(activitySession.startedAt)) / 1000,
          usage: body.usage
        });
      }
    } else if (pathname === '/api/activity/question') {
      const userText = String(body.userText || '').trim().slice(0, 10000);
      const responseId = String(body.responseId || '').trim().slice(0, 120) || crypto.randomUUID();
      if (userText) {
        const existingResponse = analytics.responses.find(item =>
          item.id === responseId && item.clientSessionId === clientSessionId
        );
        if (existingResponse) {
          existingResponse.userText = userText;
          existingResponse.transcriptionUsage = body.transcriptionUsage || existingResponse.transcriptionUsage || null;
        } else {
          analytics.responses.push({
            id: responseId,
            clientSessionId,
            provider: String(body.provider || 'unknown').slice(0, 40),
            avatar: normalizeAvatarId(String(body.avatar || '')),
            model: String(body.model || '').slice(0, 120),
            userText,
            text: '',
            usage: null,
            transcriptionUsage: body.transcriptionUsage || null,
            usdCost: null,
            createdAt: now
          });
        }
      }
    } else if (pathname === '/api/activity/response') {
      const responseText = String(body.text || '').trim().slice(0, 10000);
      if (responseText) {
        const responseId = String(body.responseId || '').trim().slice(0, 120);
        const model = String(body.model || '').slice(0, 120);
        const realtimeCost = String(body.provider || '').toLowerCase() === 'openai'
          ? calculateOpenAICost(model, body.usage)
          : null;
        const transcriptionCost = String(body.provider || '').toLowerCase() === 'openai'
          ? calculateTranscriptionCost(body.transcriptionUsage)
          : null;
        const hasCost = Boolean(realtimeCost || transcriptionCost);
        const totalUsdCost = Number(((realtimeCost?.usd || 0) + (transcriptionCost?.usd || 0)).toFixed(8));
        const responseRecord = {
          id: responseId || crypto.randomUUID(),
          clientSessionId,
          provider: String(body.provider || 'unknown').slice(0, 40),
          avatar: normalizeAvatarId(String(body.avatar || '')),
          model,
          userText: String(body.userText || '').trim().slice(0, 10000),
          text: responseText,
          usage: realtimeCost ? {
            inputTokens: realtimeCost.inputTokens,
            outputTokens: realtimeCost.outputTokens,
            textInputTokens: realtimeCost.textInputTokens,
            audioInputTokens: realtimeCost.audioInputTokens,
            cachedInputTokens: realtimeCost.cachedInputTokens,
            textOutputTokens: realtimeCost.textOutputTokens,
            audioOutputTokens: realtimeCost.audioOutputTokens
          } : null,
          transcriptionUsage: transcriptionCost ? {
            inputTokens: transcriptionCost.inputTokens,
            outputTokens: transcriptionCost.outputTokens
          } : null,
          usdCost: hasCost ? totalUsdCost : null,
          createdAt: now,
          answeredAt: now
        };
        const existingResponse = responseId
          ? analytics.responses.find(item => item.id === responseId && item.clientSessionId === clientSessionId)
          : null;
        if (existingResponse) {
          const originalCreatedAt = existingResponse.createdAt;
          Object.assign(existingResponse, responseRecord, { createdAt: originalCreatedAt });
        } else {
          analytics.responses.push(responseRecord);
        }
      }
    }

    // Keep a bounded local history while retaining ample management context.
    analytics.sessions = analytics.sessions.slice(-10000);
    analytics.responses = analytics.responses.slice(-50000);
    saveAnalytics();
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
  });
}

function getManagementData(avatarId) {
  const now = Date.now();
  const selectedAvatar = getManagementAvatar(avatarId);
  const avatarSessions = selectedAvatar.id === 'all'
    ? analytics.sessions
    : analytics.sessions.filter(item => (item.avatar || 'vedavyasa') === selectedAvatar.id);
  const avatarResponses = selectedAvatar.id === 'all'
    ? analytics.responses
    : analytics.responses.filter(item => (item.avatar || 'vedavyasa') === selectedAvatar.id);
  const sessionsWithDuration = avatarSessions.map(item => ({
    ...item,
    durationSeconds: Math.max(0, Math.round(((item.endedAt ? Date.parse(item.endedAt) : now) - Date.parse(item.startedAt)) / 1000))
  }));
  return {
    generatedAt: new Date(now).toISOString(),
    avatar: selectedAvatar,
    availableAvatars: getSelectableAvatars(),
    modify: isInteractionAvatar(selectedAvatar.id) ? {
      systemPrompt: getSystemPrompt(selectedAvatar.id),
      description: getAvatarDescription(selectedAvatar.id),
      display: {
        mode: selectedAvatar.defaultDisplayMode === 'video' ? 'video' : 'model',
        hasModel: Boolean(getAvatarModelPath(selectedAvatar.id)),
        hasVideos: Boolean(getAvatarVideoPath(selectedAvatar.id, 'listening') && getAvatarVideoPath(selectedAvatar.id, 'speaking'))
      },
      image: {
        url: '/management/api/avatar-image',
        hasCustomImage: getAvatarImage(selectedAvatar.id).custom
      },
      videos: Object.fromEntries([...AVATAR_VIDEO_TYPES].map(videoType => {
        const videoPath = videoType === 'intro'
          ? getIntroVideoPath(selectedAvatar.id)
          : getUploadedAvatarVideoPath(selectedAvatar.id, videoType);
        return [videoType, {
          url: `/management/api/video/${videoType}`,
          available: Boolean(videoPath),
          hasCustomVideo: Boolean(videoPath)
        }];
      }))
    } : null,
    sessions: sessionsWithDuration.slice().reverse(),
    responses: avatarResponses.slice().reverse()
  };
}

const VISITOR_KIOSK_PAGES = new Set(['/kiosk', '/kiosk/', '/kiosk/avatars']);

function loginUrl(returnTo) {
  return returnTo === '/kiosk/display' ? `/login?${new URLSearchParams({ returnTo })}` : '/login';
}

function serveLogin(res, errorMessage, returnTo) {
  fs.readFile(path.join(__dirname, 'login.html'), 'utf8', (error, template) => {
    if (error) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Unable to load the sign-in page.');
      return;
    }
    const escapedMessage = errorMessage.replace(/[&<>"']/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[character]);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(template.replace('{{LOGIN_URL}}', escapeHtml(loginUrl(returnTo)))
      .replace('{{ERROR_MESSAGE}}', escapedMessage));
  });
}

const SIGNED_IN_ERROR = 'Someone is already signed into the main interface. Please sign out of that session before signing in here.';

function hasSignedInVisitor() {
  for (const [token, session] of sessions) {
    const expiresAt = typeof session === 'number' ? session : session.expiresAt;
    if (expiresAt <= Date.now()) endVisitorSession(token);
  }
  return sessions.size > 0;
}

function handleLogin(req, res, returnTo) {
  let body = '';
  req.on('data', chunk => {
    body += chunk;
    if (body.length > 4096) req.destroy();
  });
  req.on('end', () => {
    const form = new URLSearchParams(body);
    const username = form.get('username') || '';
    const password = form.get('password') || '';

    if (!safeEqual(username, SITE_USERNAME) || !safeEqual(password, SITE_PASSWORD)) {
      serveLogin(res, 'Incorrect username or password.', returnTo);
      return;
    }

    // Reuse this browser's login; never create a second signed-in session.
    if (getSession(req)) {
      res.writeHead(303, { Location: returnTo, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    if (hasSignedInVisitor()) {
      serveLogin(res, SIGNED_IN_ERROR, returnTo);
      return;
    }

    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { expiresAt: Date.now() + SESSION_TTL_MS, avatar: null, conversationStyle: '' });
    res.writeHead(303, {
      Location: returnTo,
      'Set-Cookie': `bharat_heritage_session=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}`,
      'Cache-Control': 'no-store'
    });
    res.end();
  });
}

function requestHandler(req, res) {
  const { pathname, searchParams } = new URL(req.url, 'https://localhost');

  if (!MANAGEMENT_INTERFACE_ENABLED && (pathname === '/management' || pathname.startsWith('/management/'))) {
    res.writeHead(404, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end('Not found');
    return;
  }

  if (req.method === 'GET' && pathname === '/management/login') {
    const managementSession = getManagementSession(req);
    if (managementSession) {
      res.writeHead(303, { Location: managementSession.avatar ? '/management' : '/management/avatars' });
      res.end();
    } else {
      serveManagementLogin(res);
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/management/login') {
    handleManagementLogin(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/management/logout') {
    managementSessions.delete(getManagementSessionToken(req));
    res.writeHead(303, {
      Location: '/management/login',
      'Set-Cookie': 'bharat_heritage_management_session=; Path=/management; HttpOnly; Secure; SameSite=Strict; Max-Age=0',
      'Cache-Control': 'no-store'
    });
    res.end();
    return;
  }

  if (pathname === '/management' || pathname.startsWith('/management/')) {
    const managementSession = getManagementSession(req);
    if (!managementSession) {
      res.writeHead(303, { Location: '/management/login', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (pathname === '/management/api/general-settings' && ['GET', 'POST'].includes(req.method)) {
      if (req.method === 'GET') {
        try {
          voiceJson(res, 200, { ...generalSettings.read(), keyStatus: keyStatus(runtimeConfig()) });
        } catch { voiceJson(res, 500, { error: 'Unable to read the server configuration.' }); }
        return;
      }
      if (req.headers.origin !== `https://${req.headers.host}` ||
          !String(req.headers['content-type'] || '').startsWith('application/json') ||
          !safeEqual(String(req.headers['x-management-password'] || ''), SITE_PASSWORD)) {
        voiceJson(res, 403, { error: 'Verify the management password and try again.' });
        return;
      }
      readJsonBody(req, (error, body) => {
        if (error || !['kiosk', 'direct'].includes(body?.interfaceMode) ||
            !['openai', 'gemini'].includes(body.voiceProvider ?? 'openai')) {
          voiceJson(res, 400, { error: 'Choose an interface mode and a voice provider.' });
          return;
        }
        const keys = body.apiKeys ?? {};
        if (typeof keys !== 'object' || Array.isArray(keys) || Object.entries(keys).some(([provider, value]) =>
          !Object.hasOwn(keyNames, provider) || typeof value !== 'string' || value.length > 512 ||
          /[^!-~]/.test(value) || (value && process.env[keyNames[provider]]))) {
          voiceJson(res, 400, { error: 'Enter a valid API key for an editable provider.' });
          return;
        }
        let keysSaved = false;
        try {
          let config = runtimeConfig();
          if (Object.values(keys).some(Boolean)) {
            config = saveSharedKeys(config, keys);
            keysSaved = true;
          }
          const previous = generalSettings.read().interfaceMode;
          const saved = generalSettings.save({
            interfaceMode: body.interfaceMode,
            ...(body.voiceProvider && { voiceProvider: body.voiceProvider })
          });
          if (saved.interfaceMode !== previous) {
            handleKioskRoutes.reset();
            for (const visitor of sessions.values()) {
              if (visitor && typeof visitor === 'object') {
                visitor.avatar = null;
                visitor.kioskSelection = null;
              }
            }
          }
          voiceJson(res, 200, { ...saved, keyStatus: keyStatus(config) });
        } catch {
          voiceJson(res, 500, { error: keysSaved ? 'Keys saved. Unable to save mode and provider.' : 'Unable to save settings.' });
        }
      });
      return;
    }
    if (req.method === 'GET' && pathname === '/management/general-settings.js') {
      serveFile(res, 'management/general-settings.js', 'text/javascript; charset=utf-8');
      return;
    }
    if (req.method === 'GET' && pathname === '/management/avatars') {
      serveTemplate(res, 'management/management-avatars.html', {
        '{{MANAGEMENT_AVATAR_CARDS}}': renderManagementAvatarCards()
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/management/select-avatar') {
      let body = '';
      req.on('data', chunk => {
        body += chunk;
        if (body.length > 4096) req.destroy();
      });
      req.on('end', () => {
        const avatarId = new URLSearchParams(body).get('avatar') || '';
        if (avatarId !== 'all' && !isInteractionAvatar(avatarId)) {
          res.writeHead(303, { Location: '/management/avatars', 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        managementSession.avatar = avatarId;
        res.writeHead(303, { Location: '/management', 'Cache-Control': 'no-store' });
        res.end();
      });
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/management/avatar-image/')) {
      const avatarId = pathname.split('/').pop();
      if (!isInteractionAvatar(avatarId)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Avatar image not found');
        return;
      }
      const avatarImage = getAvatarImage(avatarId);
      serveFile(res, avatarImage.path, avatarImage.contentType);
      return;
    }

    if (req.method === 'POST' && pathname === '/management/api/avatars/prepare') {
      const suppliedPassword = String(req.headers['x-management-password'] || '');
      if (!safeEqual(suppliedPassword, SITE_PASSWORD)) {
        req.resume();
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'The management password is incorrect.' }));
        return;
      }
      readJsonBody(req, (error, body) => {
        const details = error ? { error: 'Invalid request.' } : validateAvatarDetails(body);
        if (details.error) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: details.error }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ avatarId: avatarSlug(details.name) }));
      });
      return;
    }

    const avatarDraftImageMatch = pathname.match(/^\/management\/api\/avatar-drafts\/([a-z0-9][a-z0-9-]{1,62})\/image$/);
    if (req.method === 'PUT' && avatarDraftImageMatch) {
      handleAvatarImageUpload(req, res, avatarDraftImageMatch[1], true);
      return;
    }

    const avatarDraftVideoMatch = pathname.match(/^\/management\/api\/avatar-drafts\/([a-z0-9][a-z0-9-]{1,62})\/video\/(intro|listening|speaking)$/);
    if (req.method === 'PUT' && avatarDraftVideoMatch) {
      handleAvatarVideoUpload(req, res, avatarDraftVideoMatch[1], avatarDraftVideoMatch[2], true);
      return;
    }

    const avatarDraftFinalizeMatch = pathname.match(/^\/management\/api\/avatar-drafts\/([a-z0-9][a-z0-9-]{1,62})\/finalize$/);
    if (req.method === 'POST' && avatarDraftFinalizeMatch) {
      const suppliedPassword = String(req.headers['x-management-password'] || '');
      if (!safeEqual(suppliedPassword, SITE_PASSWORD)) {
        req.resume();
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'The management password is incorrect.' }));
        return;
      }
      const avatarId = avatarDraftFinalizeMatch[1];
      readJsonBody(req, (error, body) => {
        const details = error ? { error: 'Invalid request.' } : validateAvatarDetails(body);
        if (details.error) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: details.error }));
          return;
        }
        if (isInteractionAvatar(avatarId) || avatarId === 'all') {
          res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'That avatar already exists. Please try again.' }));
          return;
        }
        const missingAssets = [];
        if (!getUploadedAvatarImage(avatarId)) missingAssets.push('static image');
        for (const videoType of ['listening', 'speaking']) {
          if (!getUploadedAvatarVideoPath(avatarId, videoType)) {
            missingAssets.push(`${videoType} video`);
          }
        }
        if (missingAssets.length) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: `Missing ${missingAssets.join(', ')}.` }));
          return;
        }
        const media = {
          portrait: getUploadedAvatarImage(avatarId).relativePath,
          listening: 'videos/listening.mp4',
          speaking: 'videos/speaking.mp4'
        };
        if (getUploadedAvatarVideoPath(avatarId, 'intro')) {
          media.intro = 'videos/intro.mp4';
        }
        const avatar = {
          id: avatarId,
          name: details.name,
          subtitle: '',
          description: details.description,
          systemPrompt: details.systemPrompt,
          media,
          defaultDisplayMode: 'video',
          enabled: true,
          createdAt: new Date().toISOString()
        };
        avatarCatalog.push(avatar);
        try {
          saveAvatarConfig(avatar);
          saveAvatarCatalog();
        } catch (saveError) {
          avatarCatalog = avatarCatalog.filter(item => item.id !== avatarId);
          console.error('Unable to finalize custom avatar:', saveError);
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'The avatar could not be saved.' }));
          return;
        }
        res.writeHead(201, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ created: true, avatar: { ...avatar, description: details.description } }));
      });
      return;
    }

    if (!managementSession.avatar) {
      res.writeHead(303, { Location: '/management/avatars', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    if (req.method === 'GET' && (pathname === '/management' || pathname === '/management/')) {
      serveFile(res, 'management/management.html');
      return;
    }
    if (req.method === 'GET' && pathname === '/management/management.css') {
      serveFile(res, 'management/management.css', 'text/css; charset=utf-8');
      return;
    }
    if (req.method === 'GET' && pathname === '/management/management.js') {
      serveFile(res, 'management/management.js', 'text/javascript; charset=utf-8');
      return;
    }
    if (req.method === 'GET' && pathname === '/management/testing.js') {
      serveFile(res, 'management/testing.js', 'text/javascript; charset=utf-8');
      return;
    }
    if (req.method === 'POST' && pathname === '/management/api/testing/session') {
      handleTestingSession(req, res, {
        https, readJsonBody, reply: voiceJson,
        settings() {
          const stored = avatarVoiceSettings(managementSession.avatar, 'openai');
          return {
            apiKey: stored.apiKey,
            voice: stored.voice,
            accent: avatarCatalog.find(avatar => avatar.id === managementSession.avatar)?.accent
          };
        }
      });
      return;
    }
    if (req.method === 'GET' && pathname === '/management/api/testing/avatar') {
      const avatar = getInteractionAvatar(managementSession.avatar);
      if (!avatar) {
        voiceJson(res, 400, { error: 'Select an individual avatar to preview its MP4 loops.' });
        return;
      }
      voiceJson(res, 200, {
        name: avatar.name,
        portraitUrl: '/management/api/avatar-image',
        listeningUrl: getAvatarVideoPath(avatar.id, 'listening') ? '/management/api/video/listening' : null,
        talkingUrl: getAvatarVideoPath(avatar.id, 'speaking') ? '/management/api/video/speaking' : null
      });
      return;
    }
    if (req.method === 'GET' && pathname === '/management/api/kiosk-status') {
      const { connected, avatar } = handleKioskRoutes.getDisplayStatus();
      voiceJson(res, 200, { connected, avatarName: getInteractionAvatar(avatar)?.name || null });
      return;
    }
    if (['GET', 'POST'].includes(req.method) && pathname === '/management/api/voice-settings') {
      handleVoiceSettings(req, res, managementSession.avatar);
      return;
    }
    if (req.method === 'GET' && pathname === '/management/api/avatar-image') {
      if (!isInteractionAvatar(managementSession.avatar)) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Select an individual avatar to view its image.');
        return;
      }
      const avatarImage = getAvatarImage(managementSession.avatar);
      serveFile(res, avatarImage.path, avatarImage.contentType);
      return;
    }
    if (req.method === 'PUT' && pathname === '/management/api/avatar-image') {
      handleAvatarImageUpload(req, res, managementSession.avatar);
      return;
    }
    const managementVideoMatch = pathname.match(/^\/management\/api\/video\/(intro|listening|speaking)$/);
    if (req.method === 'GET' && managementVideoMatch) {
      if (!isInteractionAvatar(managementSession.avatar)) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Select an individual avatar to view its video.');
        return;
      }
      const videoPath = getAvatarVideoPath(managementSession.avatar, managementVideoMatch[1]);
      if (!videoPath) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Avatar video not found');
        return;
      }
      serveVideo(req, res, videoPath);
      return;
    }
    if (req.method === 'PUT' && managementVideoMatch) {
      handleAvatarVideoUpload(req, res, managementSession.avatar, managementVideoMatch[1]);
      return;
    }
    if (req.method === 'GET' && pathname === '/management/api/intro-video') {
      const introVideoPath = getIntroVideoPath(managementSession.avatar);
      if (!introVideoPath) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Introductory video not found');
        return;
      }
      serveVideo(req, res, introVideoPath);
      return;
    }
    if (req.method === 'POST' && pathname === '/management/api/display-mode') {
      if (req.headers.origin !== `https://${req.headers.host}` ||
          !String(req.headers['content-type'] || '').startsWith('application/json') ||
          !safeEqual(String(req.headers['x-management-password'] || ''), SITE_PASSWORD)) {
        voiceJson(res, 403, { error: 'Verify the management password and try again.' });
        return;
      }
      if (!isInteractionAvatar(managementSession.avatar)) {
        voiceJson(res, 400, { error: 'Select an individual avatar before changing its display.' });
        return;
      }
      readJsonBody(req, (error, body) => {
        if (error || !['model', 'video'].includes(body?.displayMode)) {
          voiceJson(res, 400, { error: 'Choose MP4 loops or 3D lip-sync.' });
          return;
        }
        if (body.avatarId !== managementSession.avatar) {
          voiceJson(res, 409, { error: 'The selected avatar changed. Reload Management and try again.' });
          return;
        }
        const id = managementSession.avatar;
        const hasModel = Boolean(getAvatarModelPath(id));
        const hasVideos = Boolean(getAvatarVideoPath(id, 'listening') && getAvatarVideoPath(id, 'speaking'));
        if ((body.displayMode === 'model' && !hasModel) || (body.displayMode === 'video' && !hasVideos)) {
          voiceJson(res, 400, { error: 'The selected display needs its model or both MP4 loops.' });
          return;
        }
        const avatar = avatarCatalog.find(item => item.id === id);
        const updated = { ...avatar, defaultDisplayMode: body.displayMode, displayModeManaged: true };
        try {
          saveAvatarConfig(updated);
          Object.assign(avatar, updated);
          voiceJson(res, 200, { avatarId: id, display: { mode: avatar.defaultDisplayMode, hasModel, hasVideos } });
        } catch {
          voiceJson(res, 500, { error: 'Unable to save the display setting.' });
        }
      });
      return;
    }
    if (req.method === 'POST' && pathname === '/management/api/system-prompt') {
      if (!isInteractionAvatar(managementSession.avatar)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Select an individual avatar before editing its prompt.' }));
        return;
      }
      const suppliedPassword = String(req.headers['x-management-password'] || '');
      if (!safeEqual(suppliedPassword, SITE_PASSWORD)) {
        req.resume();
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'The management password is incorrect.' }));
        return;
      }
      readJsonBody(req, (error, body) => {
        if (error) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Invalid request.' }));
          return;
        }
        const systemPrompt = String(body.systemPrompt || '').trim();
        if (!systemPrompt) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'The system prompt cannot be empty.' }));
          return;
        }
        if (systemPrompt.length > 20000) {
          res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'The system prompt must be 20,000 characters or fewer.' }));
          return;
        }
        const avatar = avatarCatalog.find(item => item.id === managementSession.avatar);
        avatar.systemPrompt = systemPrompt;
        saveAvatarConfig(avatar);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify({ saved: true, systemPrompt }));
      });
      return;
    }
    if (req.method === 'POST' && pathname === '/management/api/description') {
      if (!isInteractionAvatar(managementSession.avatar)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Select an individual avatar before editing its description.' }));
        return;
      }
      const suppliedPassword = String(req.headers['x-management-password'] || '');
      if (!safeEqual(suppliedPassword, SITE_PASSWORD)) {
        req.resume();
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'The management password is incorrect.' }));
        return;
      }
      readJsonBody(req, (error, body) => {
        const description = String(body.description || '').trim();
        if (error || !description) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'The description cannot be empty.' }));
          return;
        }
        if (description.length > 500) {
          res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'The description must be 500 characters or fewer.' }));
          return;
        }
        const avatar = avatarCatalog.find(item => item.id === managementSession.avatar);
        avatar.description = description;
        saveAvatarConfig(avatar);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify({ saved: true, description }));
      });
      return;
    }
    if ((req.method === 'POST' || req.method === 'DELETE') && pathname === '/management/api/responses/delete-all') {
      const selectedAvatar = managementSession.avatar;
      const responseBelongsToAvatar = response => (response.avatar || 'vedavyasa') === selectedAvatar;
      const deletedCount = selectedAvatar === 'all'
        ? analytics.responses.length
        : analytics.responses.filter(responseBelongsToAvatar).length;
      analytics.responses = selectedAvatar === 'all'
        ? []
        : analytics.responses.filter(response => !responseBelongsToAvatar(response));
      saveAnalytics();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ deletedCount, avatar: selectedAvatar }));
      return;
    }
    const responseDeleteMatch = pathname.match(/^\/management\/api\/responses\/([^/]+)$/);
    if ((req.method === 'POST' || req.method === 'DELETE') && responseDeleteMatch) {
      if (managementSession.avatar !== 'all') {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Select All Avatars to delete responses.' }));
        return;
      }
      const responseId = decodeURIComponent(responseDeleteMatch[1]);
      const responseIndex = analytics.responses.findIndex(item => item.id === responseId);
      if (responseIndex === -1) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Response not found.' }));
        return;
      }
      analytics.responses.splice(responseIndex, 1);
      saveAnalytics();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ deleted: true, responseId }));
      return;
    }
    if (req.method === 'GET' && pathname === '/management/api/data') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(getManagementData(managementSession.avatar)));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  if (pathname === '/login' && ['GET', 'POST'].includes(req.method)) {
    const requestedPage = searchParams.get('returnTo');
    if (VISITOR_KIOSK_PAGES.has(requestedPage)) {
      res.writeHead(303, { Location: requestedPage, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    const returnTo = requestedPage === '/kiosk/display' ? requestedPage : '/avatars';
    if (req.method === 'POST') {
      handleLogin(req, res, returnTo);
    } else if (isAuthorized(req)) {
      res.writeHead(303, { Location: returnTo, 'Cache-Control': 'no-store' });
      res.end();
    } else {
      serveLogin(res, hasSignedInVisitor() ? SIGNED_IN_ERROR : '', returnTo);
    }
    return;
  }

  const questionBankMatch = pathname.match(/^\/kiosk\/api\/questions\/([a-z0-9][a-z0-9-]{1,62})$/);
  if (req.method === 'GET' && questionBankMatch) {
    const avatarId = questionBankMatch[1];
    if (!isInteractionAvatar(avatarId)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Avatar unavailable' }));
      return;
    }
    serveFile(res, getAvatarAssetPath(avatarId, 'questions.json'), 'application/json; charset=utf-8');
    return;
  }

  if (req.method === 'GET' && pathname === '/api/interface-mode') {
    voiceJson(res, 200, { interfaceMode: generalSettings.read().interfaceMode });
    return;
  }
  if (generalSettings.read().interfaceMode === 'direct' && pathname.startsWith('/kiosk')) {
    if (req.method === 'GET' && ['/kiosk', '/kiosk/', '/kiosk/languages', '/kiosk/avatars', '/kiosk/display'].includes(pathname)) {
      res.writeHead(303, { Location: '/avatars', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    if (pathname === '/kiosk/api/state') {
      voiceJson(res, 200, { operationMode: 'direct', experience: null, selectionRevision: 0, stageEntered: false, display: { connected: false } });
      return;
    }
    if (['/kiosk/api/command', '/kiosk/api/display'].includes(pathname)) {
      voiceJson(res, 409, { error: 'Kiosk mode is disabled. Use the main interface.' });
      return;
    }
  }

  // Shared look for the sign-in, picker, conversation and kiosk pages.
  if (req.method === 'GET' && Object.hasOwn(THEME_FILES, pathname)) {
    serveFile(res, pathname.slice(1), THEME_FILES[pathname]);
    return;
  }
  if (req.method === 'GET' && THEME_LOOP.test(pathname)) {
    if (!fs.existsSync(path.join(__dirname, pathname.slice(1)))) {
      res.writeHead(404, { 'Cache-Control': 'no-store' });
      res.end();
    } else if (pathname.endsWith('.jpg')) serveFile(res, pathname.slice(1), 'image/jpeg');
    else serveVideo(req, res, pathname.slice(1));
    return;
  }
  if (req.method === 'GET' && pathname === '/kiosk/api/guides') {
    voiceJson(res, 200, getSelectableAvatars().filter(avatar => liveAvatars.has(avatar.id)).map(({ id, name }) => ({ id, name })));
    return;
  }
  const kioskPreview = pathname.match(/^\/kiosk\/avatar-preview\/([a-z0-9][a-z0-9-]{1,62})$/);
  if (req.method === 'GET' && kioskPreview && isInteractionAvatar(kioskPreview[1])) {
    serveAvatarPreview(res, kioskPreview[1]);
    return;
  }

  const kioskPortrait = pathname.match(/^\/kiosk\/avatar-image\/([a-z0-9][a-z0-9-]{1,62})$/);
  if (req.method === 'GET' && kioskPortrait && isInteractionAvatar(kioskPortrait[1])) {
    const portrait = getAvatarImage(kioskPortrait[1]);
    serveFile(res, portrait.path, portrait.contentType);
    return;
  }

  if (req.method === 'GET' && pathname === '/kiosk/avatars') {
    const cards = getSelectableAvatars().map(avatar => `
      <article class="guide-card" data-guide="${escapeHtml(avatar.id)}">
        ${renderGuideArt(avatar, '/kiosk/avatar-preview')}
        <div class="guide-copy">
          <h2>${escapeHtml(avatar.name)}</h2>${avatar.subtitle ? `<p class="guide-subtitle">${escapeHtml(avatar.subtitle)}</p>` : ''}
          <p class="guide-description">${escapeHtml(avatar.description)}</p>
          <div class="guide-actions"><button class="temple-button is-gold avatar-select-button" type="button" aria-label="Speak with ${escapeHtml(avatar.name)}"${liveAvatars.has(avatar.id) ? ` id="request-${escapeHtml(avatar.id)}" data-avatar-id="${escapeHtml(avatar.id)}" data-avatar-name="${escapeHtml(avatar.name)}" data-has-intro="${Boolean(getIntroVideoPath(avatar.id))}"` : ''}>Speak</button></div>
        </div>
      </article>`).join('');
    serveTemplate(res, 'kiosk/avatars.html', { '{{AVATAR_CARDS}}': cards });
    return;
  }
  const authorized = isAuthorized(req);
  if (handleKioskRoutes(req, res, pathname, isInteractionAvatar, authorized)) return;

  // Require the display login for the main app and its private assets and APIs.
  if (!authorized) {
    res.writeHead(303, { Location: loginUrl(pathname), 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  // Separate kiosk interface; retain the site's existing authentication boundary.
  if (req.method === 'GET' && pathname === '/session-conflict') {
    serveFile(res, 'session-conflict.html');
    return;
  }
  if (req.method === 'POST' && pathname === '/api/main-app-session') {
    const reply = status => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: status === 200 }));
    };
    if (req.headers.origin !== `https://${req.headers.host}` || !req.headers['content-type']?.startsWith('application/json')) {
      reply(403);
      return;
    }
    let body = '';
    let tooLarge = false;
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1024 && !tooLarge) { tooLarge = true; reply(413); }
    });
    req.on('end', () => {
      if (tooLarge) return;
      try {
        const { action, id } = JSON.parse(body);
        reply(updateMainAppSession(action, id, getSessionToken(req)));
      } catch { reply(400); }
    });
    return;
  }
  if (req.method === 'POST' && pathname === '/logout') {
    endVisitorSession(getSessionToken(req));
    res.writeHead(303, {
      Location: '/login',
      'Set-Cookie': 'bharat_heritage_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0',
      'Cache-Control': 'no-store'
    });
    res.end();
    return;
  }

  if (req.method === 'GET' && pathname === '/avatars') {
    const entries = getSelectableAvatars().filter(avatar => liveAvatars.has(avatar.id)).map(avatar => `
      <span data-avatar-id="${escapeHtml(avatar.id)}"
        data-avatar-name="${escapeHtml(avatar.name)}"
        data-default-conversation-style="${escapeHtml(normalizeConversationStyle(avatar.id, avatar.defaultConversationStyle))}"
        data-has-intro="${Boolean(getIntroVideoPath(avatar.id))}"></span>`).join('');
    const mode = generalSettings.read().interfaceMode;
    serveTemplate(res, 'avatar-select.html', {
      '{{AVATAR_ENTRIES}}': entries,
      '{{INTERFACE_MODE}}': mode,
      '{{PICKER_CLASS}}': mode === 'direct' ? 'direct-picker' : 'hologram-idle',
      '{{MAIN_SELECTION_CONTENT}}': mode === 'direct' ? renderDirectAvatarCards() : '<h1 class="gilded">Use the kiosk to operate</h1><p>Touch the screen beside this display to begin.</p>'
    });
    return;
  }

  const directPreview = pathname.match(/^\/avatar-preview\/([a-z0-9][a-z0-9-]{1,62})$/);
  if (req.method === 'GET' && directPreview && isInteractionAvatar(directPreview[1])) {
    serveAvatarPreview(res, directPreview[1]);
    return;
  }

  if (req.method === 'GET' && pathname.startsWith('/avatar-image/')) {
    const requestedAvatarId = pathname.split('/').pop();
    const avatarId = requestedAvatarId === 'current' ? getSession(req)?.avatar : requestedAvatarId;
    if (!isInteractionAvatar(avatarId)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Avatar image not found');
      return;
    }
    const avatarImage = getAvatarImage(avatarId);
    serveFile(res, avatarImage.path, avatarImage.contentType);
    return;
  }

  if (req.method === 'GET' && pathname === '/avatar-model') {
    const avatarId = new URL(req.url, 'https://localhost').searchParams.get('avatar') || getSession(req)?.avatar;
    const modelPath = getAvatarModelPath(avatarId);
    if (!modelPath) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Selected avatar model not found');
      return;
    }
    serveFile(res, modelPath, 'model/gltf-binary');
    return;
  }

  const introVideoMatch = pathname.match(/^\/intro-video\/([a-z0-9][a-z0-9-]{1,62})$/);
  if (req.method === 'GET' && introVideoMatch && isInteractionAvatar(introVideoMatch[1])) {
    const introVideoPath = getIntroVideoPath(introVideoMatch[1]);
    if (!introVideoPath) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Introductory video not found');
      return;
    }
    serveVideo(req, res, introVideoPath);
    return;
  }

  const avatarVideoMatch = pathname.match(/^\/avatar-video\/(listening|speaking)$/);
  if (req.method === 'GET' && avatarVideoMatch) {
    const avatarId = new URL(req.url, 'https://localhost').searchParams.get('avatar') || getSession(req)?.avatar;
    const videoPath = getAvatarVideoPath(avatarId, avatarVideoMatch[1]);
    if (!videoPath) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Selected avatar video not found');
      return;
    }
    serveVideo(req, res, videoPath);
    return;
  }

  if (req.method === 'POST' && pathname === '/select-avatar') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 4096) req.destroy();
    });
    req.on('end', () => {
      const form = new URLSearchParams(body);
      const avatarId = form.get('avatar') || '';
      const requestedConversationStyle = form.get('conversationStyle') || '';
      const userSession = getSession(req);
      if (!userSession || !isInteractionAvatar(avatarId)) {
        res.writeHead(303, { Location: '/avatars', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      userSession.avatar = avatarId;
      userSession.conversationStyle = normalizeConversationStyle(avatarId, requestedConversationStyle);
      const query = new URLSearchParams({ avatar: avatarId });
      const kioskSelection = form.get('kioskSelection');
      userSession.kioskSelection = generalSettings.read().interfaceMode === 'kiosk' && /^[1-9][0-9]*$/.test(kioskSelection || '') &&
        handleKioskRoutes.isCurrentSelection(avatarId, kioskSelection) ? kioskSelection : null;
      if (userSession.kioskSelection) query.set('kioskSelection', userSession.kioskSelection);
      res.writeHead(303, {
        Location: `/?${query}`,
        'Cache-Control': 'no-store'
      });
      res.end();
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/' && !getSession(req)?.avatar) {
    res.writeHead(303, { Location: '/avatars', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  if (req.method === 'POST' && pathname.startsWith('/api/activity/')) {
    handleActivity(req, res, pathname);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/avatar-settings') {
    const userSession = getSession(req);
    const selectedAvatar = userSession?.avatar;
    if (!isInteractionAvatar(selectedAvatar)) {
      res.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'Select an avatar before starting a session.' }));
      return;
    }
    const { voiceProvider } = generalSettings.read();
    const introVideoPath = getIntroVideoPath(selectedAvatar);
    const modelPath = getAvatarModelPath(selectedAvatar);
    const videoLoopsAvailable = Boolean(
      getAvatarVideoPath(selectedAvatar, 'listening') &&
      getAvatarVideoPath(selectedAvatar, 'speaking')
    );
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(JSON.stringify({
      avatar: selectedAvatar,
      name: getInteractionAvatar(selectedAvatar)?.name || 'Heritage Guide',
      conversationStyle: userSession.conversationStyle || '',
      systemPrompt: getSystemPrompt(selectedAvatar, userSession.conversationStyle),
      defaultDisplayMode: getInteractionAvatar(selectedAvatar)?.defaultDisplayMode || 'model',
      displayModeManaged: getInteractionAvatar(selectedAvatar)?.displayModeManaged === true,
      modelProfile: getInteractionAvatar(selectedAvatar)?.modelProfile || '',
      modelUrl: modelPath ? `/avatar-model?avatar=${encodeURIComponent(selectedAvatar)}` : null,
      videoLoopsAvailable,
      voiceProvider,
      voiceModel: MODELS[voiceProvider],
      introVideoUrl: introVideoPath ? `/intro-video/${encodeURIComponent(selectedAvatar)}` : null
    }));
    return;
  }

  if (req.method === 'POST' && pathname === '/api/gemini-session') {
    if (req.headers.origin !== `https://${req.headers.host}`) {
      voiceJson(res, 403, { error: 'Same-origin request required.' });
      return;
    }
    readJsonBody(req, async (error, body) => {
      const avatar = getSession(req)?.avatar;
      if (error || !isInteractionAvatar(avatar) || body?.avatar !== avatar) {
        voiceJson(res, 409, { error: 'Avatar selection changed. Return to avatar selection and choose your guide again.' });
        return;
      }
      try {
        const { apiKey, voice } = avatarVoiceSettings(avatar, 'gemini');
        if (!apiKey) {
          voiceJson(res, 400, { error: 'Configure a Gemini API key in Management Settings.' });
          return;
        }
        // The key stays here. The page gets a token that opens one conversation.
        const { GoogleGenAI } = await loadGeminiSdk();
        const ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: 'v1beta', timeout: 15000 } });
        const config = geminiSession(getSystemPrompt(avatar, getSession(req).conversationStyle), voice, getInteractionAvatar(avatar)?.accent);
        const token = await ai.authTokens.create({
          config: {
            uses: 1,
            newSessionExpireTime: new Date(Date.now() + 60000).toISOString(),
            liveConnectConstraints: {
              model: GEMINI_MODEL,
              config: { responseModalities: config.responseModalities, speechConfig: config.speechConfig }
            },
            lockAdditionalFields: []
          }
        });
        if (!token.name) throw new Error('Missing token');
        voiceJson(res, 200, { token: token.name, model: GEMINI_MODEL, config });
      } catch (error) {
        // The reason helps whoever runs the server. Visitors and the page never see it.
        console.error('Gemini session error:', String(error?.message || error).slice(0, 300));
        voiceJson(res, 502, { error: 'Unable to start Gemini. Check the shared API key in Management Settings.' });
      }
    });
    return;
  }

  // CORS Headers for development flexibility
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Handle OpenAI Session Token request
  if (req.method === 'POST' && req.url === '/api/openai-session') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const { sdp, avatar: requestedAvatar } = JSON.parse(body);
        if (typeof sdp !== 'string' || !sdp.trim()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'The voice connection offer is missing. Refresh the app and try again.' }));
          return;
        }
        const avatar = getSession(req)?.avatar;
        if (!avatar || (requestedAvatar && requestedAvatar !== avatar)) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Avatar selection changed. Return to avatar selection and choose your guide again.' }));
          return;
        }
        const settings = avatarVoiceSettings(avatar, 'openai');
        const { apiKey, voice } = settings;
        if (typeof apiKey !== 'string' || !apiKey || /[^!-~]/.test(apiKey)) {
          voiceJson(res, 400, { error: 'Configure an OpenAI API key in Management Settings.' });
          return;
        }
        const conversationStyle = getSession(req)?.conversationStyle || '';
        const selectedSystemPrompt = getSystemPrompt(avatar, conversationStyle);
        const data = JSON.stringify(liveSession(selectedSystemPrompt, sdp, voice, getInteractionAvatar(avatar)?.accent));

        const options = {
          hostname: 'api.openai.com',
          port: 443,
          path: '/v1/live/sessions',
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(data)
          }
        };

        const apiReq = https.request(options, (apiRes) => {
          let apiBody = '';
          apiRes.on('data', d => apiBody += d);
          apiRes.on('end', () => {
            res.writeHead(apiRes.statusCode, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(apiRes.statusCode >= 400
              ? JSON.stringify({ error: 'Unable to start OpenAI. Check the shared API key in Management Settings.' })
              : apiBody);
          });
        });

        apiReq.on('error', (e) => {
          console.error("OpenAI session API error:", e);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        });

        apiReq.write(data);
        apiReq.end();
      } catch (err) {
        console.error("Error processing session token request:", err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // Serve static files
  let staticPathname;
  try {
    staticPathname = decodeURIComponent(new URL(req.url, 'https://localhost').pathname);
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  if (staticPathname === '/') staticPathname = '/index.html';
  if (LIPSYNC_FILES.has(staticPathname)) {
    serveFile(res, path.join(LIPSYNC_DIR, staticPathname.slice('/lipsync'.length)),
      MIME_TYPES[path.extname(staticPathname)] || 'application/octet-stream');
    return;
  }
  if (!PUBLIC_FILES.has(staticPathname)) {
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h1>404 File Not Found</h1>');
    return;
  }

  if (staticPathname === '/index.html') {
    serveTemplate(res, 'index.html', { '{{INTERFACE_MODE}}': generalSettings.read().interfaceMode });
    return;
  }
  const filePath = path.join(__dirname, staticPathname.slice(1));

  const extname = String(path.extname(filePath)).toLowerCase();
  const contentType = MIME_TYPES[extname] || 'application/octet-stream';

  fs.readFile(filePath, (error, content) => {
    if (error) {
      if (error.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end('<h1>404 File Not Found</h1>', 'utf-8');
      } else {
        res.writeHead(500);
        res.end(`Server Error: ${error.code}`);
      }
    } else {
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(content, 'utf-8');
    }
  });
}

const httpsServer = https.createServer(ensureHttpsCredentials(), requestHandler);
if (MANAGEMENT_INTERFACE_ENABLED) {
  const { attachKioskMonitor } = require('./kiosk-monitor-plugin');
  attachKioskMonitor({ httpsServer, isAuthorizedRequest: isManagementAuthorized });
}

const httpRedirectServer = http.createServer((req, res) => {
  const hostHeader = req.headers.host || 'localhost';
  const hostname = hostHeader.split(':')[0];
  const httpsPortSuffix = HTTPS_PORT === 443 ? '' : `:${HTTPS_PORT}`;
  const location = `https://${hostname}${httpsPortSuffix}${req.url}`;

  res.writeHead(307, { Location: location });
  res.end();
});

httpsServer.listen(HTTPS_PORT, process.env.BHL_BIND_HOST || undefined, () => {
  console.log(`Bharat Heritage Live HTTPS server running at https://localhost:${HTTPS_PORT}/`);
  console.log(`OpenAI API proxy active on https://localhost:${HTTPS_PORT}/api/openai-session`);
  console.log(`Site authentication enabled for username: ${SITE_USERNAME}`);
  console.log(`Management interface: ${MANAGEMENT_INTERFACE_ENABLED ? 'enabled' : 'disabled'}`);
  console.log(`Using certificate: ${HTTPS_CERT_PATH}`);
});

httpRedirectServer.listen(HTTP_PORT, process.env.BHL_BIND_HOST || undefined, () => {
  console.log(`HTTP redirect server running at http://localhost:${HTTP_PORT}/ -> https://localhost:${HTTPS_PORT}/`);
  console.log(`Press Ctrl+C to stop.`);
});
