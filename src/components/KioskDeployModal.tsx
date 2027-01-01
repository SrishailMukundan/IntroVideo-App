import React, { useCallback, useEffect, useState } from 'react';
import { User } from 'firebase/auth';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  RefreshCw,
  Server,
  UploadCloud,
  X,
} from 'lucide-react';
import {
  buildDefaultCharacterKioskConfig,
  CanonicalCharacter,
  computeCharacterKioskSignature,
  getCharacterImages,
} from '../types';
import { updateCharacterKioskConfig } from '../services/studioService';
import {
  createAvatarInHoloBoxManagement,
  DEFAULT_HOLOBOX_HOST,
  getHoloBoxAvatarsUrl,
  HoloBoxAuthRequiredError,
  HoloBoxAvatarsStatusResult,
  HoloBoxPluginUpdateError,
  loadSavedHoloBoxTarget,
  prepareKioskPortraitFromPose1,
  verifyHoloBoxAvatarsConnection,
} from '../services/holoboxPushService';
import { CharacterVideoOption } from './CharacterVideoModals';
import { ResilientImage } from './ResilientImage';

interface KioskDeployModalProps {
  char: CanonicalCharacter;
  introOption: CharacterVideoOption;
  listeningOption: CharacterVideoOption;
  speakingOption: CharacterVideoOption;
  firebaseUser?: User | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

function buildDefaultDescription(char: CanonicalCharacter): string {
  const existing = (char.kioskGreeting || '').trim();
  if (existing && !/^namaskaram/i.test(existing)) return existing;
  const parts = [
    char.honorificRole?.trim(),
    char.demeanorRules?.trim(),
  ].filter(Boolean);
  if (parts.length > 0) {
    return `${char.name} — ${parts.join('. ')}.`.slice(0, 400);
  }
  return `Sacred heritage guide sharing the life, teachings, and timeless wisdom of ${char.name}.`;
}

export const KioskDeployModal: React.FC<KioskDeployModalProps> = ({
  char,
  introOption,
  listeningOption,
  speakingOption,
  firebaseUser,
  onClose,
  onSaved,
}) => {
  const defaults = buildDefaultCharacterKioskConfig(char);

  // Exact fields from https://hhhhologram.tailc77a60.ts.net:8444/management/avatars ("Create a new avatar")
  const [avatarName, setAvatarName] = useState(char.name);
  const [description, setDescription] = useState(buildDefaultDescription(char));
  const [systemPrompt, setSystemPrompt] = useState(defaults.personaPrompt);

  // HoloBox connection (auto-loaded from Live Feed settings in Firestore)
  const [holoHost, setHoloHost] = useState(DEFAULT_HOLOBOX_HOST);
  const [holoToken, setHoloToken] = useState('');
  const [showManagementLogin, setShowManagementLogin] = useState(false);
  const [showPluginUpdate, setShowPluginUpdate] = useState(false);
  const [mgmtUsername, setMgmtUsername] = useState('');
  const [mgmtPassword, setMgmtPassword] = useState('');
  const [showMgmtPassword, setShowMgmtPassword] = useState(false);

  const [checkingHoloBox, setCheckingHoloBox] = useState(false);
  const [holoStatus, setHoloStatus] = useState<HoloBoxAvatarsStatusResult | null>(null);

  const [saving, setSaving] = useState(false);
  const [downloadingKit, setDownloadingKit] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [progressText, setProgressText] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [framedPortraitPreviewUrl, setFramedPortraitPreviewUrl] = useState<string | null>(null);

  const pose1ImageUrl = getCharacterImages(char)[0]?.url || char.imageUrl;

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    if (!pose1ImageUrl) {
      setFramedPortraitPreviewUrl(null);
      return;
    }
    void prepareKioskPortraitFromPose1(pose1ImageUrl, firebaseUser, char.name).then((prepared) => {
      if (cancelled || !prepared?.blob) return;
      objectUrl = URL.createObjectURL(prepared.blob);
      setFramedPortraitPreviewUrl(objectUrl);
    });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [pose1ImageUrl, firebaseUser, char.name]);

  const avatarsUrl = getHoloBoxAvatarsUrl(holoHost);
  const currentOrigin = typeof window !== 'undefined' ? window.location.origin : '';
  const onePasteDeployCmd = [
    'set "BUNDLE="',
    'for /f "delims=" %F in (\'dir /b /o-d "C:\\Users\\srish\\Downloads\\bharat-heritage-live-temple-ui*.tar.gz"\') do @if not defined BUNDLE set "BUNDLE=%F"',
    'echo Uploading %BUNDLE%',
    `scp "C:\\Users\\srish\\Downloads\\%BUNDLE%" heritage_hologram@100.72.240.33:~/bharat-heritage-live-temple-ui-latest.tar.gz && ssh -t heritage_hologram@100.72.240.33 "rm -rf ~/bharat-heritage-live-temple-ui && tar -xzf ~/bharat-heritage-live-temple-ui-latest.tar.gz && cd ~/bharat-heritage-live-temple-ui && ADD_ORIGIN='${currentOrigin}' bash install-temple-ui.sh"`,
  ].join('\n');

  const handleDownloadPluginBundle = async () => {
    if (downloadingKit || !firebaseUser) return;
    setDownloadingKit(true);
    try {
      const idToken = await firebaseUser.getIdToken();
      const res = await fetch(`/api/bharat-heritage-live/theme-bundle.tar.gz?t=${Date.now()}`, {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (!res.ok) {
        throw new Error(`Bundle download failed (HTTP ${res.status}).`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const a = document.createElement('a');
      a.href = url;
      a.download = `bharat-heritage-live-temple-ui-${stamp}.tar.gz`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to download HoloBox update bundle.');
    } finally {
      setDownloadingKit(false);
    }
  };

  const handleCopyDeployCmd = async () => {
    try {
      await navigator.clipboard.writeText(onePasteDeployCmd);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 2000);
    } catch {
      // Ignore clipboard denial
    }
  };

  const runHoloBoxCheck = useCallback(
    async (targetHost: string, targetToken: string, user?: string, pass?: string) => {
      setCheckingHoloBox(true);
      try {
        const status = await verifyHoloBoxAvatarsConnection({
          host: targetHost,
          monitorToken: targetToken,
          avatarName: char.name,
          preferredAvatarId: char.kioskAvatarId,
          managementUsername: user,
          managementPassword: pass,
        });
        setHoloStatus(status);
        if (status.needsManagementLogin) {
          setShowManagementLogin(true);
        } else if (status.reachable) {
          setShowManagementLogin(false);
        }
      } finally {
        setCheckingHoloBox(false);
      }
    },
    [char.name, char.kioskAvatarId]
  );

  useEffect(() => {
    let active = true;
    void loadSavedHoloBoxTarget().then((cfg) => {
      if (!active) return;
      const nextHost = cfg.host || DEFAULT_HOLOBOX_HOST;
      const nextToken = cfg.monitorToken || '';
      setHoloHost(nextHost);
      if (nextToken) {
        setHoloToken(nextToken);
      }
      void runHoloBoxCheck(nextHost, nextToken);
    });
    return () => {
      active = false;
    };
  }, [runHoloBoxCheck]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!avatarName.trim() || !systemPrompt.trim()) {
      setError('Avatar name and system prompt are required.');
      return;
    }

    setSaving(true);
    setError(null);
    setSavedNotice(null);
    setProgressText(`Preparing ${avatarName.trim()} for ${avatarsUrl}...`);

    try {
      const targetExistingAvatarId = holoStatus?.existingAvatarId || char.kioskAvatarId;
      const result = await createAvatarInHoloBoxManagement({
        host: holoHost,
        monitorToken: holoToken,
        char,
        avatarName: avatarName.trim(),
        description: description.trim(),
        systemPrompt: systemPrompt.trim(),
        existingAvatarId: targetExistingAvatarId,
        introOption,
        listeningOption,
        speakingOption,
        managementUsername: showManagementLogin ? mgmtUsername : undefined,
        managementPassword: showManagementLogin ? mgmtPassword : undefined,
        firebaseUser,
        onProgress: (msg) => setProgressText(msg),
      });

      const resolvedAvatarId = result.avatarId || targetExistingAvatarId;
      const syncedSignature = computeCharacterKioskSignature({
        char,
        introId: introOption.id,
        introUrl: introOption.videoUrl,
        listeningId: listeningOption.id,
        listeningUrl: listeningOption.videoUrl,
        speakingId: speakingOption.id,
        speakingUrl: speakingOption.videoUrl,
        description: description.trim(),
        systemPrompt: systemPrompt.trim(),
      });

      setProgressText('Updating character status in Studio...');
      await updateCharacterKioskConfig({
        charId: char.charId,
        kioskEnabled: true,
        kioskGreeting: description.trim(),
        kioskPersonaPrompt: systemPrompt.trim(),
        introVideoId: introOption.id,
        listeningVideoId: listeningOption.id,
        speakingVideoId: speakingOption.id,
        kioskSyncedSignature: syncedSignature,
        kioskAvatarId: resolvedAvatarId,
      });
      await onSaved();

      setHoloStatus({
        reachable: true,
        avatarsUrl: result.avatarsUrl,
        avatarsCount:
          result.avatarsCount ??
          (result.updated ? holoStatus?.avatarsCount || 1 : (holoStatus?.avatarsCount || 0) + 1),
        avatarPresent: true,
        existingAvatarId: resolvedAvatarId,
        supportsDirectUpdate: holoStatus?.supportsDirectUpdate,
      });
      setSavedNotice(result.updated ? 'Character updated in kiosk' : 'Character added to kiosk');
    } catch (err) {
      if (err instanceof HoloBoxAuthRequiredError) {
        setShowManagementLogin(true);
        setError(err.message);
      } else if (err instanceof HoloBoxPluginUpdateError) {
        setShowPluginUpdate(true);
        setError(err.message);
      } else {
        setError(
          err instanceof Error ? err.message : `Unable to sync ${avatarName.trim()} to ${avatarsUrl}.`
        );
      }
    } finally {
      setProgressText(null);
      setSaving(false);
    }
  };

  const isReupload = Boolean(holoStatus?.avatarPresent || char.kioskEnabled);
  const needsV9UpdateForReupload = Boolean(
    isReupload && holoStatus?.reachable && holoStatus.supportsDirectUpdate === false
  );
  const shouldShowPluginUpdate = Boolean(
    showPluginUpdate ||
      (holoStatus &&
        (holoStatus.needsPluginUpdate || holoStatus.missingOrigin || needsV9UpdateForReupload))
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-md p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-label={`${isReupload ? 'Reupload' : 'Add'} ${char.name} to Kiosk`}
    >
      <div className="liquid-glass w-full max-w-2xl overflow-hidden flex flex-col max-h-[92vh] my-auto">
        <div className="px-6 py-4 border-b border-amber-200/12 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-11 h-14 rounded-xl overflow-hidden bg-[#1a080a] border border-amber-300/35 shrink-0">
              <ResilientImage
                src={framedPortraitPreviewUrl || pose1ImageUrl}
                alt={char.name}
                className="w-full h-full object-cover object-top"
              />
            </div>
            <div className="min-w-0">
              <h3 className="text-base font-serif font-semibold text-stone-100 truncate">
                {isReupload ? `Reupload ${char.name} to Kiosk` : `Add ${char.name} to Kiosk`}
              </h3>
              <p className="text-xs text-stone-400 truncate">
                {isReupload
                  ? `Updates Pose 1 portrait, videos, and prompt in ${avatarsUrl}`
                  : `Creates this avatar using Pose 1 portrait directly in ${avatarsUrl}`}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="p-2 rounded-xl text-stone-400 hover:text-stone-100 hover:bg-white/10 transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 overflow-y-auto space-y-4">
          {/* HoloBox Status Bar */}
          <div className="rounded-xl bg-black/35 border border-amber-300/20 px-3.5 py-2.5 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-medium text-amber-200 min-w-0">
                <Server className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                <span className="font-mono truncate">{avatarsUrl}</span>
              </div>
              <div className="flex items-center gap-2.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setShowPluginUpdate((prev) => !prev)}
                  className="text-[11px] text-stone-400 hover:text-amber-200 inline-flex items-center gap-1 cursor-pointer"
                >
                  <Download className="w-3 h-3" />
                  <span>Update Plugin</span>
                </button>
                <button
                  type="button"
                  disabled={checkingHoloBox}
                  onClick={() =>
                    void runHoloBoxCheck(
                      holoHost,
                      holoToken,
                      showManagementLogin ? mgmtUsername : undefined,
                      showManagementLogin ? mgmtPassword : undefined
                    )
                  }
                  className="text-[11px] text-stone-300 hover:text-amber-200 inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3 h-3 ${checkingHoloBox ? 'animate-spin' : ''}`} />
                  <span>Check</span>
                </button>
              </div>
            </div>

            {holoStatus && (
              <div
                className={`text-[11px] px-2.5 py-1.5 rounded-lg border flex items-center gap-2 ${
                  holoStatus.reachable && !holoStatus.needsManagementLogin && !holoStatus.needsPluginUpdate
                    ? 'bg-emerald-950/40 border-emerald-400/30 text-emerald-200'
                    : 'bg-amber-950/45 border-amber-400/30 text-amber-200'
                }`}
              >
                {holoStatus.reachable && !holoStatus.needsManagementLogin && !holoStatus.needsPluginUpdate ? (
                  <>
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    <span>
                      Connected ({holoStatus.avatarsCount} avatar
                      {holoStatus.avatarsCount === 1 ? '' : 's'} currently in /management/avatars
                      {holoStatus.avatarPresent ? ` · ${char.name} is already added` : ''}).
                    </span>
                  </>
                ) : (
                  <>
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                    <span>{holoStatus.error}</span>
                  </>
                )}
              </div>
            )}

            {shouldShowPluginUpdate && (
              <div className="pt-2 border-t border-amber-200/10 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-amber-200">
                    {needsV9UpdateForReupload
                      ? 'Install HoloBox plugin update (enables in-place reupload + auto-refreshing Hologram display):'
                      : 'HoloBox plugin update (installs avatar bridge, auto-refreshing Hologram display & Studio origin):'}
                  </span>
                  {firebaseUser && (
                    <button
                      type="button"
                      disabled={downloadingKit}
                      onClick={() => void handleDownloadPluginBundle()}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-semibold liquid-btn-primary inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      {downloadingKit ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Download className="w-3 h-3" />
                      )}
                      <span>1. Download Bundle</span>
                    </button>
                  )}
                </div>
                <div className="flex items-start gap-2 bg-black/50 border border-amber-300/20 rounded-lg px-2.5 py-2">
                  <code className="text-[10px] text-amber-100 font-mono whitespace-pre-wrap break-all flex-1 leading-relaxed">
                    {onePasteDeployCmd}
                  </code>
                  <button
                    type="button"
                    onClick={() => void handleCopyDeployCmd()}
                    className="px-2 py-1 rounded-md text-[10px] liquid-btn-secondary inline-flex items-center gap-1 shrink-0 cursor-pointer"
                  >
                    {copiedCmd ? (
                      <Check className="w-3 h-3 text-emerald-400" />
                    ) : (
                      <Copy className="w-3 h-3 text-amber-300" />
                    )}
                    <span>{copiedCmd ? 'Copied' : '2. Copy'}</span>
                  </button>
                </div>
              </div>
            )}

            {showManagementLogin && (
              <div className="pt-1.5 border-t border-amber-200/10 space-y-2">
                <p className="text-[11px] text-amber-200/90 flex items-center gap-1.5">
                  <Lock className="w-3 h-3 shrink-0" />
                  <span>Management interface login (used once to authenticate with /management/avatars):</span>
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-[1fr_1fr_auto] gap-2">
                  <input
                    type="text"
                    name="holobox_mgmt_user"
                    value={mgmtUsername}
                    onChange={(e) => setMgmtUsername(e.target.value)}
                    placeholder="/management username"
                    autoComplete="off"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    className="px-3 py-2 rounded-xl text-xs liquid-input"
                  />
                  <div className="relative flex items-center">
                    <input
                      type={showMgmtPassword ? 'text' : 'password'}
                      name="holobox_mgmt_pass"
                      value={mgmtPassword}
                      onChange={(e) => setMgmtPassword(e.target.value)}
                      placeholder="/management password"
                      autoComplete="off"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      className="w-full pl-3 pr-9 py-2 rounded-xl text-xs liquid-input"
                    />
                    <button
                      type="button"
                      onClick={() => setShowMgmtPassword((v) => !v)}
                      aria-label={showMgmtPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-2.5 text-stone-400 hover:text-amber-200 transition-colors cursor-pointer"
                    >
                      {showMgmtPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                  <button
                    type="button"
                    disabled={checkingHoloBox || !mgmtPassword}
                    onClick={() => {
                      setError(null);
                      void runHoloBoxCheck(holoHost, holoToken, mgmtUsername, mgmtPassword);
                    }}
                    className="px-3 py-2 rounded-xl text-xs font-medium liquid-btn-secondary inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    {checkingHoloBox ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Check className="w-3.5 h-3.5 text-amber-300" />
                    )}
                    <span>Verify</span>
                  </button>
                </div>
                <p className="text-[10px] text-stone-400">
                  Tip: If you are already signed in to <span className="font-mono text-stone-300">/management/avatars</span> in your browser, refresh that tab once and click <span className="text-amber-200 font-medium">Check</span> above to connect automatically.
                </p>
              </div>
            )}
          </div>

          {/* Kiosk Portrait Preview — exact 800x1200 carved temple arch uploaded to /management/avatars */}
          {pose1ImageUrl && (
            <div className="rounded-xl bg-black/35 border border-amber-300/20 p-3 flex items-center gap-3.5">
              <div className="w-20 h-[120px] rounded-lg overflow-hidden border border-amber-300/40 bg-[#1a080a] shrink-0 shadow-md">
                {framedPortraitPreviewUrl ? (
                  <img
                    src={framedPortraitPreviewUrl}
                    alt={`${char.name} Kiosk portrait preview`}
                    className="w-full h-full object-cover object-top"
                  />
                ) : (
                  <div className="w-full h-full flex items-center justify-center">
                    <Loader2 className="w-4 h-4 animate-spin text-amber-300/70" />
                  </div>
                )}
              </div>
              <div className="min-w-0 space-y-1">
                <div className="text-xs font-semibold text-amber-100">
                  Kiosk &amp; Speak Portrait (Auto-Framed in Temple Arch)
                </div>
                <p className="text-[11px] text-stone-400 leading-relaxed">
                  Uploaded directly as the Static Image in <span className="font-mono text-stone-300">/management/avatars</span> with the carved sandstone arch baked in and centered below the marigold garland.
                </p>
              </div>
            </div>
          )}

          {/* 1. AVATAR NAME */}
          <div className="space-y-1.5">
            <label className="text-[11px] font-semibold uppercase tracking-wider text-stone-300 block">
              Avatar Name
            </label>
            <input
              type="text"
              value={avatarName}
              onChange={(e) => setAvatarName(e.target.value)}
              required
              placeholder="e.g. Ramanujacharya"
              className="w-full px-3.5 py-2.5 rounded-xl text-sm liquid-input"
            />
          </div>

          {/* 2. DESCRIPTION */}
          <div className="space-y-1.5">
            <label className="text-[11px] font-semibold uppercase tracking-wider text-stone-300 block">
              Description
            </label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={2}
              required
              placeholder="Describe the guide and the wisdom they share."
              className="w-full px-3.5 py-2.5 rounded-xl text-sm liquid-input resize-y"
            />
          </div>

          {/* 3. SYSTEM PROMPT */}
          <div className="space-y-1.5">
            <label className="text-[11px] font-semibold uppercase tracking-wider text-stone-300 block">
              System Prompt
            </label>
            <textarea
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              rows={4}
              required
              placeholder="Define the avatar's identity, knowledge, tone, and response rules."
              className="w-full px-3.5 py-2.5 rounded-xl text-sm liquid-input resize-y leading-relaxed"
            />
          </div>


          {progressText && (
            <div className="px-3.5 py-2.5 rounded-xl bg-amber-950/50 border border-amber-400/35 text-xs text-amber-100 flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin text-amber-300 shrink-0" />
              <span>{progressText}</span>
            </div>
          )}

          {error && (
            <div className="px-3.5 py-2.5 rounded-xl bg-red-950/60 border border-red-400/40 text-xs text-red-200 leading-relaxed">
              {error}
            </div>
          )}

          {savedNotice && (
            <div className="px-3.5 py-3 rounded-xl bg-emerald-950/50 border border-emerald-400/35 text-xs text-emerald-200 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              <span>{savedNotice}</span>
            </div>
          )}

          <div className="pt-2 border-t border-amber-200/10 flex items-center justify-end gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl text-xs font-medium liquid-btn-secondary cursor-pointer"
            >
              Close
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-5 py-2 rounded-xl text-xs font-semibold liquid-btn-primary inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {saving ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>{isReupload ? 'Reuploading...' : 'Adding Avatar...'}</span>
                </>
              ) : isReupload ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Reupload to Kiosk</span>
                </>
              ) : (
                <>
                  <UploadCloud className="w-3.5 h-3.5" />
                  <span>Add to Kiosk</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
