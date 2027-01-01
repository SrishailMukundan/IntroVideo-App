import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { User } from 'firebase/auth';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  CloudUpload,
  Download,
  ExternalLink,
  Film,
  FolderOpen,
  Link2,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  connectGoogleDriveAccount,
  DRIVE_TARGET_ACCOUNT_EMAIL,
  DriveConnectionState,
  getCachedDriveAccessToken,
  getDriveConnectionStatus,
  isDriveBackupAvailable,
  subscribeDriveConnection,
} from '../firebase';
import {
  CanonicalCharacter,
  CATEGORY_OPTIONS,
  CreditRequest,
  DEFAULT_CONTRIBUTOR_CREDITS,
  EffectiveStudioRole,
  formatTimestamp,
  getEffectiveMemberCredits,
  HeritageVideo,
  isMudraClipKind,
  isRepeatingLoopClipKind,
  ProjectWithClips,
  StudioMember,
  StudioWorkspace,
  VideoAspectRatio,
  VideoCategory,
} from '../types';
import {
  addExistingHeritageVideo,
  createCreditRequest,
  deleteHeritageVideo,
  failVideoGeneration,
  formatStudioErrorMessage,
  getNextLiveVideoSeq,
  updateHeritageVideoUrl,
} from '../services/studioService';
import {
  DRIVE_INTRODUCTION_ROOT_FOLDER,
  DRIVE_STUDIO_FOLDER_NAME,
  ensureStudioDriveFolderOnServer,
  extractGoogleDriveFileId,
  extractStreamFileKey,
  fetchServerDriveStatus,
  getGoogleDrivePreviewUrl,
  isGoogleDriveUrl,
  resolveDriveFolderPathForHeritageVideo,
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
} from '../services/videoVaultService';
import {
  AvatarLoopStudio,
  formatClipKindLabel,
  inferHoloBoxClipKind,
  isAvatarLoopVideo,
} from './AvatarLoopStudio';
import { PersistentVideoPlayer } from './PersistentVideoPlayer';
import { ProjectVideoEditor } from './ProjectVideoEditor';
import { ResilientImage } from './ResilientImage';
import { EditingInitialSelection } from './VideoEditingView';

interface VideoStudioViewProps {
  user: User;
  actorName: string;
  isAdmin: boolean;
  selfRole: EffectiveStudioRole | null;
  selfMember: StudioMember | null;
  studio: StudioWorkspace;
  characters: CanonicalCharacter[];
  videos: HeritageVideo[];
  projects: ProjectWithClips[];
  creditRequests: CreditRequest[];
  onRefresh: () => Promise<void>;
  onNavigateTab: (tab: 'characters') => void;
  onOpenInEditing?: (selection: EditingInitialSelection) => void;
}

type StudioViewMode = 'hub' | 'intro' | 'loops' | 'archive';

function isSafeVideoHref(rawUrl: string): boolean {
  if (!rawUrl) return false;
  if (/^\/api\/videos\/stream\/(vid_[0-9]+|proj_[a-zA-Z0-9_-]+)$/.test(rawUrl)) return true;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function getSafeEmbedUrl(rawUrl: string): string | null {
  try {
    const driveId = extractGoogleDriveFileId(rawUrl);
    if (driveId) {
      return getGoogleDrivePreviewUrl(driveId);
    }

    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host === 'youtu.be') {
      const id = parsed.pathname.replace(/^\/+/, '').split('/')[0];
      return /^[a-zA-Z0-9_-]{6,20}$/.test(id)
        ? `https://www.youtube.com/embed/${id}`
        : null;
    }
    if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com') {
      const v = parsed.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{6,20}$/.test(v)) {
        return `https://www.youtube.com/embed/${v}`;
      }
      const match = parsed.pathname.match(/^\/(embed|shorts)\/([a-zA-Z0-9_-]{6,20})/);
      if (match) {
        return `https://www.youtube.com/embed/${match[2]}`;
      }
    }
    if (host === 'vimeo.com' || host === 'www.vimeo.com' || host === 'player.vimeo.com') {
      const match = parsed.pathname.match(/\/(?:video\/)?([0-9]{5,15})/);
      if (match) {
        return `https://player.vimeo.com/video/${match[1]}`;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export const VideoStudioView: React.FC<VideoStudioViewProps> = ({
  user,
  actorName,
  isAdmin,
  selfRole,
  selfMember,
  studio,
  characters,
  videos,
  projects,
  creditRequests,
  onRefresh,
  onNavigateTab,
  onOpenInEditing,
}) => {
  const memberCredits = useMemo(
    () => getEffectiveMemberCredits(selfRole, selfMember),
    [selfRole, selfMember]
  );

  const isContributor = !isAdmin;
  const assignedProjectId = selfMember?.assignedProjectId || '';
  const visibleProjects = useMemo(() => {
    if (isAdmin) return projects;
    if (!assignedProjectId) return [];
    return projects.filter((p) => p.project.projectId === assignedProjectId);
  }, [isAdmin, projects, assignedProjectId]);

  const assignedProjectEntry = visibleProjects[0] || null;

  const myPendingCreditRequest = useMemo(
    () => creditRequests.find((r) => r.requesterUid === user.uid && r.status === 'pending') || null,
    [creditRequests, user.uid]
  );

  const [showCreditRequestModal, setShowCreditRequestModal] = useState(false);
  const [requestAmount, setRequestAmount] = useState<number>(DEFAULT_CONTRIBUTOR_CREDITS);
  const [requestReason, setRequestReason] = useState('');
  const [isSubmittingCreditRequest, setIsSubmittingCreditRequest] = useState(false);
  const [creditRequestNotice, setCreditRequestNotice] = useState('');
  const [creditRequestError, setCreditRequestError] = useState('');

  const activeCharacters = useMemo(
    () => characters.filter((c) => !c.archived),
    [characters]
  );

  const assignedProjectCharacterIds = useMemo(() => {
    if (!assignedProjectEntry) return [];
    return Array.isArray(assignedProjectEntry.project.characterIds)
      ? assignedProjectEntry.project.characterIds
      : [];
  }, [assignedProjectEntry]);

  const assignedProjectCharacters = useMemo(() => {
    if (!assignedProjectEntry || assignedProjectCharacterIds.length === 0) return [];
    const allowedSet = new Set(assignedProjectCharacterIds);
    return activeCharacters.filter((c) => allowedSet.has(c.charId));
  }, [activeCharacters, assignedProjectEntry, assignedProjectCharacterIds]);

  const loopVideosCount = useMemo(() => {
    if (!isContributor) {
      return videos.filter((v) => isAvatarLoopVideo(v)).length;
    }
    const allowedSet = new Set(assignedProjectCharacterIds);
    return videos.filter((v) => {
      const kind = inferHoloBoxClipKind(v);
      if (kind !== 'speaking' && kind !== 'listening') return false;
      return (v.characterIds || []).some((id) => allowedSet.has(id));
    }).length;
  }, [videos, isContributor, assignedProjectCharacterIds]);

  const [studioView, setStudioView] = useState<StudioViewMode>('hub');
  const [archiveFilter, setArchiveFilter] = useState<'all' | 'mine'>('all');
  const [activePlaybackVideoId, setActivePlaybackVideoId] = useState<string | null>(null);

  useEffect(() => {
    if (isContributor && !assignedProjectEntry && studioView === 'loops') {
      setStudioView('hub');
    }
  }, [isContributor, assignedProjectEntry, studioView]);

  const handleSubmitCreditRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreditRequestError('');
    setCreditRequestNotice('');
    setIsSubmittingCreditRequest(true);
    try {
      await createCreditRequest({
        user,
        actorName,
        projectId: assignedProjectEntry?.project.projectId || assignedProjectId,
        projectTitle: assignedProjectEntry?.project.title || '',
        requestedCredits: requestAmount,
        reason: requestReason,
      });
      setRequestReason('');
      setShowCreditRequestModal(false);
      setCreditRequestNotice(
        `Requested +${requestAmount} additional credits. A Core Admin will review your request.`
      );
      await onRefresh();
    } catch (err: unknown) {
      setCreditRequestError(
        err instanceof Error ? err.message : 'Unable to submit credit request.'
      );
    } finally {
      setIsSubmittingCreditRequest(false);
    }
  };

  // Google Drive connection & sync state
  const [driveState, setDriveState] = useState<DriveConnectionState>(() =>
    getDriveConnectionStatus()
  );
  const [isConnectingDrive, setIsConnectingDrive] = useState(false);
  const [driveNotice, setDriveNotice] = useState('');
  const [driveError, setDriveError] = useState('');
  const [syncingVideoId, setSyncingVideoId] = useState<string | null>(null);
  const [isSyncingAll, setIsSyncingAll] = useState(false);
  const autoSyncInFlightRef = useRef(false);
  const failedAutoSyncIdsRef = useRef<Set<string>>(new Set());

  const isDriveOwner =
    (user.email || '').trim().toLowerCase() === DRIVE_TARGET_ACCOUNT_EMAIL.toLowerCase();

  useEffect(() => {
    return subscribeDriveConnection((next) => setDriveState(next));
  }, []);

  // Immediately check if server-side Drive backup (permanent Secrets or active admin session) is ready
  useEffect(() => {
    let cancelled = false;
    void fetchServerDriveStatus(user)
      .then((status) => {
        if (cancelled) return;
        const errText = status.error || status.lastError || '';
        if (errText) {
          setDriveError(errText);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [user]);

  useEffect(() => {
    if (!driveState.connected || driveState.folderUrl) return;
    const token = getCachedDriveAccessToken();
    void ensureStudioDriveFolderOnServer({
      firebaseUser: user,
      driveAccessToken: token || undefined,
    }).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : '';
      if (msg) setDriveError(msg);
    });
  }, [user, driveState.connected, driveState.folderUrl]);

  const handleConnectGoogleDrive = async (
    targetEmail: string = DRIVE_TARGET_ACCOUNT_EMAIL
  ): Promise<string | null> => {
    setDriveError('');
    setDriveNotice('');
    setIsConnectingDrive(true);
    try {
      const { accessToken, accountEmail } = await connectGoogleDriveAccount(targetEmail);
      await ensureStudioDriveFolderOnServer({
        firebaseUser: user,
        driveAccessToken: accessToken,
      });
      failedAutoSyncIdsRef.current.clear();
      setDriveNotice(
        `Google Drive backup activated (${accountEmail}). All Studio users' videos will now back up automatically to "${DRIVE_STUDIO_FOLDER_NAME}".`
      );
      return accessToken;
    } catch (err: unknown) {
      setDriveError(
        err instanceof Error ? err.message : 'Unable to activate Google Drive backup.'
      );
      return null;
    } finally {
      setIsConnectingDrive(false);
    }
  };

  // Add / Delete Existing Heritage Video state
  const [showAddVideoForm, setShowAddVideoForm] = useState(false);
  const [addSourceType, setAddSourceType] = useState<'file' | 'url'>('file');
  const [addTitle, setAddTitle] = useState('');
  const [addCategory, setAddCategory] = useState<VideoCategory>('livermore_temple_history');
  const [addDescription, setAddDescription] = useState('');
  const [addAspectRatio, setAddAspectRatio] = useState<VideoAspectRatio>('16:9');
  const [addCharIds, setAddCharIds] = useState<string[]>([]);
  const [addFile, setAddFile] = useState<File | null>(null);
  const [addExternalUrl, setAddExternalUrl] = useState('');
  const [isAddingVideo, setIsAddingVideo] = useState(false);
  const [archiveError, setArchiveError] = useState('');
  const [confirmDeleteVideoId, setConfirmDeleteVideoId] = useState<string | null>(null);
  const [deletingVideoId, setDeletingVideoId] = useState<string | null>(null);
  const [cancellingVideoId, setCancellingVideoId] = useState<string | null>(null);

  const localArchiveVideos = useMemo(
    () =>
      videos.filter(
        (v) =>
          v.status === 'completed' &&
          v.videoUrl.startsWith('/api/videos/stream/') &&
          (isAdmin || v.createdByUid === user.uid)
      ),
    [videos, isAdmin, user.uid]
  );

  const stalledArchiveVideos = useMemo(
    () =>
      videos.filter(
        (v) => v.status === 'generating' && (isAdmin || v.createdByUid === user.uid)
      ),
    [videos, isAdmin, user.uid]
  );

  const getDriveFolderPathForVideo = useCallback(
    (vid: HeritageVideo): string[] => resolveDriveFolderPathForHeritageVideo(vid, projects),
    [projects]
  );

  const handleResolveDriveFolder = async () => {
    setDriveError('');
    setIsConnectingDrive(true);
    try {
      const status = await fetchServerDriveStatus(user);
      if (status.connected) {
        if (!status.folderUrl) {
          await ensureStudioDriveFolderOnServer({
            firebaseUser: user,
            driveAccessToken: getCachedDriveAccessToken() || undefined,
          });
        }
        return;
      }
      if (isDriveOwner) {
        await handleConnectGoogleDrive(DRIVE_TARGET_ACCOUNT_EMAIL);
      } else {
        setDriveError(
          `Google Drive folder for ${DRIVE_TARGET_ACCOUNT_EMAIL} is not active yet.`
        );
      }
    } catch (err: unknown) {
      setDriveError(
        err instanceof Error ? err.message : 'Unable to open Google Drive folder.'
      );
    } finally {
      setIsConnectingDrive(false);
    }
  };

  const handleCancelStuckArchiveVideo = async (vid: HeritageVideo) => {
    setArchiveError('');
    setCancellingVideoId(vid.videoId);
    try {
      await failVideoGeneration({
        user,
        actorName,
        videoId: vid.videoId,
        errorMessage: 'Stalled render cancelled by user.',
      });
      await onRefresh();
    } catch (err: unknown) {
      setArchiveError(
        formatStudioErrorMessage(err, 'Unable to cancel stalled render.')
      );
    } finally {
      setCancellingVideoId(null);
    }
  };

  const handleSaveArchiveVideoToDrive = async (vid: HeritageVideo) => {
    setArchiveError('');
    setDriveError('');
    setDriveNotice('');

    const fileKey = extractStreamFileKey(vid.videoUrl);
    if (!fileKey) {
      setArchiveError('This video does not have a local studio file to upload to Google Drive.');
      return;
    }

    if (!isDriveBackupAvailable()) {
      await fetchServerDriveStatus(user).catch(() => null);
    }
    let driveToken: string | null = getCachedDriveAccessToken();
    if (!isDriveBackupAvailable()) {
      if (!isDriveOwner) {
        setArchiveError(
          `Automatic Google Drive backup to ${DRIVE_TARGET_ACCOUNT_EMAIL} is not active yet. Your video is safely saved in Studio and will back up automatically once server Drive backup is enabled.`
        );
        return;
      }
      driveToken = await handleConnectGoogleDrive(DRIVE_TARGET_ACCOUNT_EMAIL);
      if (!driveToken) return;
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
        folderPath: getDriveFolderPathForVideo(vid),
        description: `${vid.title}: Hindu Heritage Hall Studio\n\n${vid.scenePrompt}`,
      });

      const cachedBlob = await getVideoBlobFromVault([vid.videoId, fileKey]);
      if (cachedBlob && uploaded.fileId) {
        await saveVideoBlobToVault([vid.videoId, `drive:${uploaded.fileId}`], cachedBlob);
      }

      await updateHeritageVideoUrl(vid.videoId, uploaded.webViewLink);
      failedAutoSyncIdsRef.current.delete(vid.videoId);
      setDriveNotice(
        `Backed up "${vid.title}" permanently to ${DRIVE_STUDIO_FOLDER_NAME} (${DRIVE_TARGET_ACCOUNT_EMAIL}).`
      );
      await onRefresh();
    } catch (err: unknown) {
      setArchiveError(
        err instanceof Error ? err.message : 'Unable to save video to Google Drive.'
      );
    } finally {
      setSyncingVideoId(null);
    }
  };

  const syncPendingVideosToDrive = useCallback(
    async (driveToken: string | null, targets: HeritageVideo[], silentErrors: boolean) => {
      if (targets.length === 0 || autoSyncInFlightRef.current) return;
      autoSyncInFlightRef.current = true;
      setIsSyncingAll(true);
      let syncedCount = 0;
      const failedTitles: string[] = [];
      let firstErrorMessage = '';

      try {
        for (const vid of targets) {
          if (!isDriveBackupAvailable() && !driveToken) break;
          const activeToken = getCachedDriveAccessToken() || driveToken || undefined;
          const fileKey = extractStreamFileKey(vid.videoUrl);
          if (!fileKey) continue;
          try {
            await ensureServerVideoFromVault({
              fileKey,
              firebaseUser: user,
              fallbackKeys: [vid.videoId],
            });
            const uploaded = await uploadServerVideoToGoogleDrive({
              firebaseUser: user,
              driveAccessToken: activeToken,
              fileKey,
              fileName: sanitizeDriveFileName(vid.title, vid.videoId),
              folderPath: getDriveFolderPathForVideo(vid),
              description: `${vid.title}: Hindu Heritage Hall Studio\n\n${vid.scenePrompt}`,
            });
            const cachedBlob = await getVideoBlobFromVault([vid.videoId, fileKey]);
            if (cachedBlob && uploaded.fileId) {
              await saveVideoBlobToVault([vid.videoId, `drive:${uploaded.fileId}`], cachedBlob);
            }
            await updateHeritageVideoUrl(vid.videoId, uploaded.webViewLink);
            failedAutoSyncIdsRef.current.delete(vid.videoId);
            syncedCount += 1;
          } catch (err: unknown) {
            failedAutoSyncIdsRef.current.add(vid.videoId);
            failedTitles.push(vid.title);
            if (!firstErrorMessage && err instanceof Error && err.message) {
              firstErrorMessage = err.message;
            }
          }
        }

        if (syncedCount > 0) {
          await onRefresh();
          setDriveError('');
          setDriveNotice(
            `Backed up ${syncedCount} video${
              syncedCount === 1 ? '' : 's'
            } permanently to ${driveState.folderName || DRIVE_STUDIO_FOLDER_NAME} (${DRIVE_TARGET_ACCOUNT_EMAIL}).`
          );
        }
        if (failedTitles.length > 0) {
          const detail = firstErrorMessage ? ` Reason: ${firstErrorMessage}` : '';
          const msg = `Could not back up ${failedTitles.length} video${
            failedTitles.length === 1 ? '' : 's'
          } (${failedTitles.join(', ')}) to Google Drive.${detail}`;
          setDriveError(msg);
          if (!silentErrors) {
            setArchiveError(msg);
          }
        }
      } finally {
        autoSyncInFlightRef.current = false;
        setIsSyncingAll(false);
      }
    },
    [driveState.folderName, getDriveFolderPathForVideo, onRefresh, user]
  );

  // Automatically back up all pending local videos & loops whenever Drive backup is active (server or owner session)
  useEffect(() => {
    if (!driveState.connected || localArchiveVideos.length === 0) return;
    const pendingTargets = localArchiveVideos.filter(
      (v) => !failedAutoSyncIdsRef.current.has(v.videoId)
    );
    if (pendingTargets.length === 0) return;
    void syncPendingVideosToDrive(getCachedDriveAccessToken(), pendingTargets, true);
  }, [driveState.connected, localArchiveVideos, syncPendingVideosToDrive]);

  const filteredVideos = useMemo(() => {
    if (archiveFilter === 'mine') {
      return videos.filter((v) => v.createdByUid === user.uid);
    }
    return videos;
  }, [videos, archiveFilter, user.uid]);

  const resetAddVideoForm = () => {
    setAddTitle('');
    setAddCategory('livermore_temple_history');
    setAddDescription('');
    setAddAspectRatio('16:9');
    setAddCharIds([]);
    setAddFile(null);
    setAddExternalUrl('');
    setAddSourceType('file');
    setArchiveError('');
  };

  const handleAddExistingVideo = async (e: React.FormEvent) => {
    e.preventDefault();
    setArchiveError('');
    setDriveNotice('');

    if (addTitle.trim().length < 3) {
      setArchiveError('Enter a video title (at least 3 characters).');
      return;
    }
    if (addDescription.trim().length < 15) {
      setArchiveError('Enter a short description (at least 15 characters).');
      return;
    }

    setIsAddingVideo(true);
    let nextSeq = studio.latestVideoSeq + 1;
    let nextVideoId = `vid_${nextSeq}`;
    let resolvedVideoUrl = '';
    let savedToDrive = false;

    try {
      nextSeq = await getNextLiveVideoSeq(studio.latestVideoSeq);
      nextVideoId = `vid_${nextSeq}`;
      if (addSourceType === 'file') {
        if (!addFile) {
          throw new Error('Choose an MP4, MOV, or WebM video file.');
        }
        if (addFile.size > 50 * 1024 * 1024) {
          throw new Error('Video file exceeds 50 MB. Use a Google Drive or HTTPS link instead.');
        }

        const idToken = await user.getIdToken();
        const uploadRes = await fetch(
          `/api/videos/upload?videoId=${encodeURIComponent(nextVideoId)}`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${idToken}`,
              'Content-Type': addFile.type || 'video/mp4',
            },
            body: addFile,
          }
        );
        const uploadJson = (await uploadRes.json()) as { videoUrl?: string; error?: string };
        if (!uploadRes.ok || !uploadJson.videoUrl) {
          throw new Error(uploadJson.error || 'Video file upload failed.');
        }
        resolvedVideoUrl = uploadJson.videoUrl;

        // Immediately cache the FFmpeg-normalized H.264 MP4 in the browser's IndexedDB vault
        const cachedBlob =
          (await cacheStreamUrlInVault([nextVideoId], uploadJson.videoUrl)) || addFile;
        if (cachedBlob === addFile) {
          await saveVideoBlobToVault([nextVideoId], addFile);
        }

        if (!isDriveBackupAvailable()) {
          await fetchServerDriveStatus(user).catch(() => null);
        }
        if (isDriveBackupAvailable()) {
          try {
            const uploadedDrive = await uploadServerVideoToGoogleDrive({
              firebaseUser: user,
              driveAccessToken: getCachedDriveAccessToken() || undefined,
              fileKey: nextVideoId,
              fileName: sanitizeDriveFileName(addTitle.trim(), nextVideoId),
              folderPath: [DRIVE_INTRODUCTION_ROOT_FOLDER, 'Uploaded Videos'],
              description: `${addTitle.trim()}: Hindu Heritage Hall Studio\n\n${addDescription.trim()}`,
            });
            if (cachedBlob && uploadedDrive.fileId) {
              await saveVideoBlobToVault(
                [nextVideoId, `drive:${uploadedDrive.fileId}`],
                cachedBlob
              );
            }
            resolvedVideoUrl = uploadedDrive.webViewLink;
            savedToDrive = true;
          } catch (driveErr: unknown) {
            setDriveError(
              `Saved "${addTitle.trim()}" in Studio, but Google Drive upload failed: ${
                driveErr instanceof Error ? driveErr.message : 'Unable to upload to Google Drive.'
              }`
            );
          }
        }
      } else {
        const trimmedUrl = addExternalUrl.trim();
        if (!isSafeVideoHref(trimmedUrl) || !trimmedUrl.startsWith('https://')) {
          throw new Error('Enter a valid https:// video link.');
        }
        resolvedVideoUrl = trimmedUrl;
      }

      const featuredChars = addCharIds
        .map((id) => activeCharacters.find((c) => c.charId === id))
        .filter((c): c is CanonicalCharacter => Boolean(c));

      await addExistingHeritageVideo({
        user,
        actorName,
        studio,
        videoSeq: nextSeq,
        title: addTitle,
        category: addCategory,
        scenePrompt: addDescription,
        characters: featuredChars,
        aspectRatio: addAspectRatio,
        videoUrl: resolvedVideoUrl,
      });

      if (savedToDrive) {
        setDriveNotice(
          `Uploaded "${addTitle.trim()}" and backed it up permanently to ${DRIVE_STUDIO_FOLDER_NAME} (${DRIVE_TARGET_ACCOUNT_EMAIL}).`
        );
      }

      setActivePlaybackVideoId(nextVideoId);
      setShowAddVideoForm(false);
      resetAddVideoForm();
      await onRefresh();
    } catch (err: unknown) {
      setArchiveError(err instanceof Error ? err.message : 'Unable to add video.');
    } finally {
      setIsAddingVideo(false);
    }
  };

  const handleDeleteVideo = async (vid: HeritageVideo, backupToDriveFirst: boolean) => {
    setArchiveError('');
    setDriveError('');
    setDeletingVideoId(vid.videoId);
    try {
      const existingDriveFileId = extractGoogleDriveFileId(vid.videoUrl);
      const localFileKey = extractStreamFileKey(vid.videoUrl);
      let backedUpInDrive = Boolean(existingDriveFileId);

      // If requested on a video not yet uploaded to Drive, back it up permanently first
      if (backupToDriveFirst && localFileKey && vid.status === 'completed') {
        let driveToken: string | null = getCachedDriveAccessToken();
        if (!isDriveBackupAvailable()) {
          if (!isDriveOwner) {
            setArchiveError(
              `Server Drive backup to ${DRIVE_TARGET_ACCOUNT_EMAIL} is not active right now.`
            );
            setDeletingVideoId(null);
            return;
          }
          driveToken = await handleConnectGoogleDrive(DRIVE_TARGET_ACCOUNT_EMAIL);
          if (!driveToken) {
            setDeletingVideoId(null);
            return;
          }
        }
        await ensureServerVideoFromVault({
          fileKey: localFileKey,
          firebaseUser: user,
          fallbackKeys: [vid.videoId],
        });
        await uploadServerVideoToGoogleDrive({
          firebaseUser: user,
          driveAccessToken: driveToken || undefined,
          fileKey: localFileKey,
          fileName: sanitizeDriveFileName(vid.title, vid.videoId),
          folderPath: getDriveFolderPathForVideo(vid),
          description: `${vid.title}: Hindu Heritage Hall Studio (Archived Backup)\n\n${vid.scenePrompt}`,
        });
        backedUpInDrive = true;
      }

      // Remove only from the Studio app. Google Drive backups in hinduheritagehall@gmail.com are NEVER deleted
      await deleteHeritageVideo(vid.videoId);

      await deleteVideoBlobFromVault([
        vid.videoId,
        localFileKey,
        existingDriveFileId ? `drive:${existingDriveFileId}` : undefined,
      ]);

      if (vid.videoUrl.startsWith('/api/videos/stream/')) {
        try {
          const idToken = await user.getIdToken();
          await fetch(`/api/videos/file/${encodeURIComponent(vid.videoId)}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${idToken}` },
          });
        } catch {
          // Temporary server copy already uncached
        }
      }

      setConfirmDeleteVideoId(null);
      if (backedUpInDrive) {
        setDriveNotice(
          `Removed "${vid.title}" from Studio. Its permanent backup remains safely saved in ${DRIVE_TARGET_ACCOUNT_EMAIL}'s Google Drive.`
        );
      }
      await onRefresh();
    } catch (err: unknown) {
      setArchiveError(err instanceof Error ? err.message : 'Unable to delete video.');
    } finally {
      setDeletingVideoId(null);
    }
  };

  return (
    <div className="space-y-8">
      {/* Top Header Bar */}
      {studioView === 'hub' ? (
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pb-4 border-b border-amber-200/12">
          <div className="space-y-1">
            <h1 className="text-3xl lg:text-4xl font-semibold text-stone-100">
              Video Studio
            </h1>
            <div className="flex flex-wrap items-center gap-3 text-xs text-stone-400">
              <span>
                Video Credits:{' '}
                <span className="font-mono font-semibold text-amber-300 tabular-nums">
                  {memberCredits.unlimited
                    ? 'Unlimited'
                    : `${memberCredits.balance} remaining`}
                </span>
                {!memberCredits.unlimited && memberCredits.used > 0 ? (
                  <span className="text-stone-500"> · {memberCredits.used} used</span>
                ) : null}
              </span>
              {isContributor && !memberCredits.unlimited && (
                myPendingCreditRequest ? (
                  <span className="text-amber-300 font-medium">
                    · Request pending (+{myPendingCreditRequest.requestedCredits} credits)
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setCreditRequestError('');
                      setShowCreditRequestModal(true);
                    }}
                    className={`px-2.5 py-1 text-[11px] font-semibold cursor-pointer ${
                      memberCredits.balance <= 15
                        ? 'liquid-btn-primary'
                        : 'liquid-btn-secondary text-amber-300'
                    }`}
                  >
                    Request More Credits
                  </button>
                )
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={() => setStudioView('archive')}
            className="px-5 py-2.5 text-xs font-semibold liquid-btn-secondary inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Film className="w-4 h-4 text-amber-400" />
            <span className="tabular-nums">Saved Videos ({videos.length})</span>
          </button>
        </div>
      ) : (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-amber-200/12">
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={() => setStudioView('hub')}
              className="px-4 py-2.5 text-xs font-semibold liquid-btn-secondary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4 text-amber-400" />
              <span>Video Studio</span>
            </button>
            <h1 className="text-2xl lg:text-3xl font-semibold text-stone-100">
              {studioView === 'intro'
                ? 'Introduction Videos'
                : studioView === 'loops'
                  ? isContributor
                    ? 'Speaking & Listening Loops'
                    : 'HoloBox Avatar Clips'
                  : 'Saved Videos'}
            </h1>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs text-stone-400 font-mono tabular-nums">
            <span>
              Credits:{' '}
              <span className="font-semibold text-amber-300">
                {memberCredits.unlimited ? 'Unlimited' : `${memberCredits.balance} left`}
              </span>
            </span>
            {isContributor && !memberCredits.unlimited && (
              myPendingCreditRequest ? (
                <span className="font-sans text-amber-300 font-medium">
                  Request pending (+{myPendingCreditRequest.requestedCredits})
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setCreditRequestError('');
                    setShowCreditRequestModal(true);
                  }}
                  className={`font-sans px-3 py-1.5 text-[11px] font-semibold cursor-pointer ${
                    memberCredits.balance <= 15
                      ? 'liquid-btn-primary'
                      : 'liquid-btn-secondary text-amber-300'
                  }`}
                >
                  Request More Credits
                </button>
              )
            )}
          </div>
        </div>
      )}

      {creditRequestNotice && (
        <div className="p-3.5 liquid-banner-ok flex items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{creditRequestNotice}</span>
          </div>
          <button
            type="button"
            onClick={() => setCreditRequestNotice('')}
            className="text-emerald-300 hover:text-emerald-100 cursor-pointer"
            aria-label="Dismiss credit request notice"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {showCreditRequestModal && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-md flex items-center justify-center p-4">
          <form
            onSubmit={handleSubmitCreditRequest}
            className="liquid-glass w-full max-w-md p-6 space-y-5"
          >
            <div className="flex items-center justify-between pb-3 border-b border-white/10">
              <h3 className="text-lg font-semibold text-stone-100">Request More Credits</h3>
              <button
                type="button"
                onClick={() => setShowCreditRequestModal(false)}
                className="p-1.5 rounded-lg text-stone-400 hover:text-stone-100 hover:bg-white/6 cursor-pointer"
                aria-label="Close credit request dialog"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-4">
              <p className="text-xs text-stone-300 leading-relaxed">
                Current balance:{' '}
                <strong className="font-mono text-amber-300 tabular-nums">
                  {memberCredits.balance} credits
                </strong>
                {assignedProjectEntry ? (
                  <>
                    {' '}for <strong className="text-stone-100">{assignedProjectEntry.project.title}</strong>.
                  </>
                ) : (
                  '.'
                )}
              </p>

              <div className="space-y-2">
                <label className="block text-xs font-medium text-stone-300">
                  Additional Credits Needed
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {[50, 100, 150].map((amt) => (
                    <button
                      key={amt}
                      type="button"
                      onClick={() => setRequestAmount(amt)}
                      className={`py-2 text-xs font-mono font-semibold cursor-pointer ${
                        requestAmount === amt ? 'liquid-btn-primary' : 'liquid-btn-secondary'
                      }`}
                    >
                      +{amt}
                    </button>
                  ))}
                </div>
                <input
                  type="number"
                  min={10}
                  max={500}
                  step={10}
                  value={requestAmount}
                  onChange={(e) => setRequestAmount(Math.max(10, Math.min(500, Number(e.target.value) || 50)))}
                  className="w-full px-3.5 py-2 text-sm font-mono liquid-input"
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-stone-300">
                  Note for Admin (optional)
                </label>
                <textarea
                  rows={3}
                  maxLength={400}
                  value={requestReason}
                  onChange={(e) => setRequestReason(e.target.value)}
                  placeholder="Briefly explain which scenes still need rendering..."
                  className="w-full px-3.5 py-2 text-sm liquid-input resize-none"
                />
              </div>

              {creditRequestError && (
                <div className="p-3 liquid-banner-err text-xs text-red-100">
                  {creditRequestError}
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-white/10">
              <button
                type="button"
                onClick={() => setShowCreditRequestModal(false)}
                className="px-4 py-2 text-xs font-medium liquid-btn-secondary cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSubmittingCreditRequest}
                className="px-5 py-2 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {isSubmittingCreditRequest && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Submit Request</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {driveNotice && (
        <div className="p-3.5 liquid-banner-ok flex items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{driveNotice}</span>
          </div>
          <button
            type="button"
            onClick={() => setDriveNotice('')}
            className="text-emerald-300 hover:text-emerald-100 cursor-pointer"
            aria-label="Dismiss Google Drive notice"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {driveError && (
        <div className="p-3.5 liquid-banner-err flex items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
            <span>{driveError}</span>
          </div>
          <button
            type="button"
            onClick={() => setDriveError('')}
            className="text-red-300 hover:text-red-100 cursor-pointer"
            aria-label="Dismiss Google Drive error"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* HUB VIEW: Two Large Primary Cards for Admins and Assigned Contributors */}
      {studioView === 'hub' && (
        <div className="space-y-8">
          <section
            className={`grid grid-cols-1 ${
              isAdmin || assignedProjectEntry ? 'lg:grid-cols-2' : 'max-w-2xl'
            } gap-7`}
          >
            {/* Large Card 1: Introduction Videos (~2 min) */}
            {isContributor && !assignedProjectEntry ? (
              <div className="liquid-glass p-8 sm:p-9 flex flex-col justify-between min-h-[260px] space-y-5">
                <div className="space-y-4">
                  <div className="w-14 h-14 liquid-icon-well text-amber-400 flex items-center justify-center">
                    <Film className="w-7 h-7" />
                  </div>
                  <div className="space-y-2">
                    <h2 className="text-2xl sm:text-3xl font-semibold text-stone-100 leading-tight">
                      No Introduction Video Project Assigned
                    </h2>
                    <p className="text-sm text-stone-400 leading-relaxed">
                      Contributors can only edit and generate videos for the Introduction Video project assigned to them. Ask a Core Admin to assign your project.
                    </p>
                  </div>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setStudioView('intro')}
                className="group text-left liquid-glass-interactive p-8 sm:p-9 flex flex-col justify-between min-h-[300px] cursor-pointer"
              >
                <div className="space-y-6">
                  <div className="flex items-center justify-between gap-4">
                    <div className="w-14 h-14 liquid-icon-well group-hover:bg-amber-600 group-hover:text-white text-amber-400 flex items-center justify-center transition-colors">
                      <Film className="w-7 h-7" />
                    </div>
                    <span className="text-xs font-mono tabular-nums text-stone-400">
                      {isContributor && assignedProjectEntry
                        ? `Assigned Project · ${assignedProjectEntry.clips.length} scenes`
                        : `~2 min · Multi-Scene · ${visibleProjects.length} ${visibleProjects.length === 1 ? 'project' : 'projects'}`}
                    </span>
                  </div>

                  <div className="space-y-2.5">
                    <h2 className="text-3xl sm:text-4xl font-semibold text-stone-100 leading-tight text-balance">
                      {isContributor && assignedProjectEntry
                        ? assignedProjectEntry.project.title
                        : 'Introduction Videos'}
                    </h2>
                    <p className="text-base text-stone-400 leading-relaxed">
                      {isContributor
                        ? 'Your assigned Introduction Video project. You can edit scenes and generate clips using your allotted credits.'
                        : 'Introduce characters in ~2-minute multi-scene stories.'}
                    </p>
                  </div>

                  {/* Visual Character Preview Strip */}
                  {(isContributor ? assignedProjectCharacters : activeCharacters).length > 0 && (
                    <div className="grid grid-cols-4 gap-2.5 pt-2">
                      {(isContributor ? assignedProjectCharacters : activeCharacters)
                        .slice(0, 4)
                        .map((char) => (
                          <div
                            key={char.charId}
                            className="aspect-[4/3] rounded-xl holobox-pure-canvas border border-amber-200/20 shadow-xs overflow-hidden"
                          >
                            <ResilientImage
                              src={char.imageUrl}
                              alt={char.name}
                              className="w-full h-full object-cover object-top"
                            />
                          </div>
                        ))}
                    </div>
                  )}
                </div>

                <div className="pt-7 mt-6 border-t border-amber-200/12 flex items-center justify-between">
                  <span className="text-sm font-semibold text-amber-400 group-hover:text-amber-300">
                    {isContributor ? 'Open Assigned Project' : 'Open Introduction Studio'}
                  </span>
                  <ArrowRight className="w-5 h-5 text-amber-400 group-hover:translate-x-1 transition-transform" />
                </div>
              </button>
            )}

            {/* Large Card 2: HoloBox Avatar Clips (Admins: all types/chars; Contributors: speaking & listening loops for assigned project characters) */}
            {(isAdmin || Boolean(assignedProjectEntry)) && (
              <button
                type="button"
                onClick={() => setStudioView('loops')}
                className="group text-left liquid-glass-interactive p-8 sm:p-9 flex flex-col justify-between min-h-[300px] cursor-pointer"
              >
                <div className="space-y-6">
                  <div className="flex items-center justify-between gap-4">
                    <div className="w-14 h-14 liquid-icon-well group-hover:bg-amber-600 group-hover:text-white text-amber-400 flex items-center justify-center transition-colors">
                      <Repeat className="w-7 h-7" />
                    </div>
                    <span className="text-xs font-mono tabular-nums text-stone-400">
                      {isContributor
                        ? `5s Loops · ${assignedProjectCharacters.length} ${
                            assignedProjectCharacters.length === 1 ? 'character' : 'characters'
                          } · ${loopVideosCount} clips`
                        : `3s–5s · Zero-Jump · ${loopVideosCount} clips`}
                    </span>
                  </div>

                  <div className="space-y-2.5">
                    <h2 className="text-3xl sm:text-4xl font-semibold text-stone-100 leading-tight text-balance">
                      {isContributor ? 'Speaking & Listening Loops' : 'HoloBox Avatar Clips'}
                    </h2>
                    <p className="text-base text-stone-400 leading-relaxed">
                      {isContributor && assignedProjectEntry
                        ? `Generate speaking and listening loops for the characters needed in "${assignedProjectEntry.project.title}".`
                        : 'Speaking, listening, idle standby, transitions, Namaste greetings & blessings.'}
                    </p>
                  </div>

                  {isContributor && (
                    assignedProjectCharacters.length > 0 ? (
                      <div className="grid grid-cols-4 gap-2.5 pt-2">
                        {assignedProjectCharacters.slice(0, 4).map((char) => (
                          <div
                            key={char.charId}
                            className="aspect-[4/3] rounded-xl holobox-pure-canvas border border-amber-200/20 shadow-xs overflow-hidden"
                          >
                            <ResilientImage
                              src={char.imageUrl}
                              alt={char.name}
                              className="w-full h-full object-cover object-top"
                            />
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="text-xs text-amber-300/85 pt-1">
                        No characters selected for your assigned project yet. Ask an Admin to select them in Project Settings.
                      </p>
                    )
                  )}
                </div>

                <div className="pt-7 mt-6 border-t border-amber-200/12 flex items-center justify-between">
                  <span className="text-sm font-semibold text-amber-400 group-hover:text-amber-300">
                    {isContributor ? 'Open Speaking & Listening Loops' : 'Open HoloBox Clip Studio'}
                  </span>
                  <ArrowRight className="w-5 h-5 text-amber-400 group-hover:translate-x-1 transition-transform" />
                </div>
              </button>
            )}
          </section>
        </div>
      )}

      {/* INTRODUCTION VIDEOS (~2 min multi-scene editor) */}
      {studioView === 'intro' && (
        <div className="space-y-6">
          <ProjectVideoEditor
            user={user}
            actorName={actorName}
            isAdmin={isAdmin}
            studio={studio}
            characters={characters}
            projects={visibleProjects}
            onRefresh={onRefresh}
            onNavigateTab={onNavigateTab}
            onOpenInEditing={onOpenInEditing}
            onPublishedToArchive={(videoId) => {
              setActivePlaybackVideoId(videoId);
              setStudioView('archive');
            }}
          />
        </div>
      )}

      {/* SPEAKING & LISTENING VIDEOS (Admins: all characters & clip types; Assigned Contributors: speaking/listening loops for project characters) */}
      {studioView === 'loops' && (isAdmin || Boolean(assignedProjectEntry)) && (
        <div className="space-y-6">
          <AvatarLoopStudio
            user={user}
            actorName={actorName}
            isAdmin={isAdmin}
            studio={studio}
            characters={characters}
            videos={videos}
            contributorMode={isContributor}
            allowedCharacterIds={isContributor ? assignedProjectCharacterIds : undefined}
            assignedProjectTitle={isContributor ? assignedProjectEntry?.project.title : undefined}
            memberCredits={isContributor ? memberCredits : undefined}
            onRequestMoreCredits={
              isContributor
                ? () => {
                    setCreditRequestError('');
                    setShowCreditRequestModal(true);
                  }
                : undefined
            }
            onRefresh={onRefresh}
            onNavigateTab={onNavigateTab}
          />
        </div>
      )}

      {/* SAVED VIDEOS ARCHIVE */}
      {studioView === 'archive' && (
        <section className="space-y-6">
          {stalledArchiveVideos.length > 0 && (
            <div className="p-4 liquid-banner-warn space-y-2.5 text-xs">
              <div className="flex items-start gap-2.5">
                <AlertCircle className="w-4 h-4 text-amber-400 mt-0.5 shrink-0" />
                <div className="space-y-1">
                  <p className="font-semibold text-amber-100">
                    Unfinished Render{stalledArchiveVideos.length === 1 ? '' : 's'} ({stalledArchiveVideos.length})
                  </p>
                  <p className="text-amber-200/90 leading-relaxed">
                    Cancel any stalled render below to clear it.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap gap-2 pl-6">
                {stalledArchiveVideos.map((vid) => (
                  <button
                    key={vid.videoId}
                    type="button"
                    disabled={cancellingVideoId === vid.videoId}
                    onClick={() => void handleCancelStuckArchiveVideo(vid)}
                    className="px-3.5 py-2 liquid-btn-primary disabled:opacity-50 font-medium inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    {cancellingVideoId === vid.videoId ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="w-3.5 h-3.5" />
                    )}
                    <span>
                      Cancel &ldquo;{vid.title}&rdquo;
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-center gap-1 liquid-segmented w-fit">
              <button
                type="button"
                onClick={() => setArchiveFilter('all')}
                className={`px-4 py-1.5 text-xs font-medium rounded-full transition-all whitespace-nowrap shrink-0 cursor-pointer ${
                  archiveFilter === 'all'
                    ? 'liquid-segment-active font-semibold'
                    : 'text-stone-300 hover:text-amber-300'
                }`}
              >
                All Videos ({videos.length})
              </button>
              <button
                type="button"
                onClick={() => setArchiveFilter('mine')}
                className={`px-4 py-1.5 text-xs font-medium rounded-full transition-all whitespace-nowrap shrink-0 cursor-pointer ${
                  archiveFilter === 'mine'
                    ? 'liquid-segment-active font-semibold'
                    : 'text-stone-300 hover:text-amber-300'
                }`}
              >
                My Videos
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {driveState.folderUrl ? (
                <a
                  href={driveState.folderUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-4 py-2.5 text-xs font-medium liquid-btn-secondary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                >
                  <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
                  <span>Open Drive Folder</span>
                </a>
              ) : (
                <button
                  type="button"
                  disabled={isConnectingDrive}
                  onClick={() => void handleResolveDriveFolder()}
                  className="px-4 py-2.5 text-xs font-medium liquid-btn-secondary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                >
                  {isConnectingDrive ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                  ) : (
                    <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
                  )}
                  <span>Open Drive Folder</span>
                </button>
              )}

              {isAdmin && (
                <button
                  type="button"
                  onClick={() => {
                    setArchiveError('');
                    setShowAddVideoForm((prev) => !prev);
                  }}
                  className="px-5 py-2.5 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>{showAddVideoForm ? 'Close Form' : 'Upload / Add Video'}</span>
                </button>
              )}
            </div>
          </div>

          {archiveError && !showAddVideoForm && (
            <div className="p-4 liquid-banner-err flex items-start gap-2.5 text-xs">
              <AlertCircle className="w-4 h-4 text-red-400 mt-0.5 shrink-0" />
              <p>{archiveError}</p>
            </div>
          )}

          {showAddVideoForm && (
            <form
              onSubmit={handleAddExistingVideo}
              className="liquid-glass p-6 lg:p-8 space-y-6"
            >
              <div className="flex items-center justify-between pb-4 border-b border-amber-200/12">
                <h3 className="text-xl font-semibold text-stone-100">
                  Upload or Link Video
                </h3>
                <button
                  type="button"
                  onClick={() => {
                    setShowAddVideoForm(false);
                    setArchiveError('');
                  }}
                  className="p-1.5 text-stone-400 hover:text-stone-100 cursor-pointer"
                  aria-label="Close add video form"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                <div className="lg:col-span-7 space-y-4">
                  <div>
                    <label className="block text-xs font-medium text-stone-300 mb-1.5">
                      Video Title
                    </label>
                    <input
                      type="text"
                      required
                      maxLength={120}
                      value={addTitle}
                      disabled={isAddingVideo}
                      onChange={(e) => setAddTitle(e.target.value)}
                      placeholder="e.g., Character Introduction: Adi Shankaracharya"
                      className="w-full px-4 py-2.5 text-sm liquid-input"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-medium text-stone-300 mb-1.5">
                        Category
                      </label>
                      <select
                        value={addCategory}
                        disabled={isAddingVideo}
                        onChange={(e) => setAddCategory(e.target.value as VideoCategory)}
                        className="w-full px-3.5 py-2.5 text-sm liquid-input"
                      >
                        {CATEGORY_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-stone-300 mb-1.5">
                        Aspect Ratio
                      </label>
                      <div className="grid grid-cols-2 gap-2">
                        {(['16:9', '9:16'] as VideoAspectRatio[]).map((ratio) => (
                          <button
                            key={ratio}
                            type="button"
                            disabled={isAddingVideo}
                            onClick={() => setAddAspectRatio(ratio)}
                            className={`py-2.5 px-3 text-xs font-medium rounded-xl border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                              addAspectRatio === ratio
                                ? 'bg-amber-900/55 text-amber-100 border-amber-400/70'
                                : 'bg-[#1d090b]/70 text-stone-300 border-amber-200/15 hover:border-amber-400/40'
                            }`}
                          >
                            {ratio === '16:9' ? '16:9 Wide' : '9:16 Portrait'}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-stone-300 mb-1.5">
                      Short Description
                    </label>
                    <textarea
                      rows={3}
                      required
                      value={addDescription}
                      disabled={isAddingVideo}
                      onChange={(e) => setAddDescription(e.target.value)}
                      placeholder="Brief summary of this video..."
                      className="w-full px-4 py-2.5 text-sm liquid-input"
                    />
                  </div>

                  {activeCharacters.length > 0 && (
                    <div>
                      <span className="block text-xs font-medium text-stone-300 mb-1.5">
                        Characters (Optional)
                      </span>
                      <div className="flex flex-wrap gap-2">
                        {activeCharacters.map((c) => {
                          const selected = addCharIds.includes(c.charId);
                          return (
                            <button
                              key={c.charId}
                              type="button"
                              disabled={isAddingVideo}
                              onClick={() =>
                                setAddCharIds((prev) =>
                                  prev.includes(c.charId)
                                    ? prev.filter((id) => id !== c.charId)
                                    : prev.length < 6
                                      ? [...prev, c.charId]
                                      : prev
                                )
                              }
                              className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                                selected
                                  ? 'bg-amber-900/55 text-amber-100 border-amber-400/70'
                                  : 'bg-[#1d090b]/70 text-stone-300 border-amber-200/15 hover:border-amber-400/40'
                              }`}
                            >
                              {c.name}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                <div className="lg:col-span-5 liquid-glass-warm p-5 flex flex-col justify-between space-y-5">
                  <div className="space-y-4">
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={isAddingVideo}
                        onClick={() => {
                          setAddSourceType('file');
                          setArchiveError('');
                        }}
                        className={`py-2.5 px-3 text-xs font-medium rounded-xl border inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
                          addSourceType === 'file'
                            ? 'bg-amber-900/55 text-amber-100 border-amber-400/70'
                            : 'bg-[#1d090b]/70 text-stone-300 border-amber-200/15 hover:border-amber-400/40'
                        }`}
                      >
                        <Upload className="w-3.5 h-3.5" />
                        <span>Upload File</span>
                      </button>
                      <button
                        type="button"
                        disabled={isAddingVideo}
                        onClick={() => {
                          setAddSourceType('url');
                          setArchiveError('');
                        }}
                        className={`py-2.5 px-3 text-xs font-medium rounded-xl border inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
                          addSourceType === 'url'
                            ? 'bg-amber-900/55 text-amber-100 border-amber-400/70'
                            : 'bg-[#1d090b]/70 text-stone-300 border-amber-200/15 hover:border-amber-400/40'
                        }`}
                      >
                        <Link2 className="w-3.5 h-3.5" />
                        <span>HTTPS Link</span>
                      </button>
                    </div>

                    {addSourceType === 'file' ? (
                      <label className="w-full py-8 px-4 rounded-xl bg-[#140607]/85 border border-dashed border-amber-200/25 hover:border-amber-400/60 transition-colors flex flex-col items-center justify-center text-center gap-2 cursor-pointer">
                        <Upload className="w-5 h-5 text-amber-400" />
                        <span className="text-xs font-medium text-stone-200">
                          {addFile ? addFile.name : 'Choose MP4, MOV, or WebM (max 50 MB)'}
                        </span>
                        <input
                          type="file"
                          accept="video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov"
                          disabled={isAddingVideo}
                          onChange={(e) => {
                            const picked = e.target.files?.[0] || null;
                            setAddFile(picked);
                            setArchiveError('');
                          }}
                          className="hidden"
                        />
                      </label>
                    ) : (
                      <input
                        type="url"
                        value={addExternalUrl}
                        disabled={isAddingVideo}
                        onChange={(e) => setAddExternalUrl(e.target.value)}
                        placeholder="https://drive.google.com/file/d/.../view"
                        className="w-full px-3.5 py-2.5 text-sm liquid-input"
                      />
                    )}
                  </div>

                  <div className="space-y-3 pt-2">
                    {archiveError && (
                      <div className="p-3 liquid-banner-err text-xs flex items-start gap-2">
                        <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                        <span>{archiveError}</span>
                      </div>
                    )}

                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        disabled={isAddingVideo}
                        onClick={() => {
                          setShowAddVideoForm(false);
                          setArchiveError('');
                        }}
                        className="px-4 py-2.5 text-xs font-medium liquid-btn-secondary whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={isAddingVideo}
                        className="px-5 py-2.5 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                      >
                        {isAddingVideo ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Plus className="w-3.5 h-3.5" />
                        )}
                        <span>{isAddingVideo ? 'Saving...' : 'Save Video'}</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </form>
          )}

          {filteredVideos.length === 0 ? (
            <div className="liquid-glass p-12 text-center space-y-5">
              <Film className="w-9 h-9 text-stone-500 mx-auto" />
              <h3 className="text-xl font-semibold text-stone-100">
                No Saved Videos Yet
              </h3>
              <div className="flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => setStudioView('intro')}
                  className="px-5 py-2.5 text-xs font-semibold liquid-btn-primary cursor-pointer"
                >
                  Create Introduction (~2 min)
                </button>
                {(isAdmin || Boolean(assignedProjectEntry)) && (
                  <button
                    type="button"
                    onClick={() => setStudioView('loops')}
                    className="px-5 py-2.5 text-xs font-semibold liquid-btn-secondary cursor-pointer"
                  >
                    {isContributor ? 'Create Speaking / Listening Loop' : 'Create 5s Chatbot Loop'}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {filteredVideos.map((vid) => {
                const isPlaying =
                  activePlaybackVideoId === vid.videoId || vid.status === 'completed';
                const safeHref = isSafeVideoHref(vid.videoUrl);
                const embedUrl = safeHref ? getSafeEmbedUrl(vid.videoUrl) : null;
                const isDriveBacked = isGoogleDriveUrl(vid.videoUrl);
                const isLocalStream = vid.videoUrl.startsWith('/api/videos/stream/');
                const canDelete = isAdmin || vid.createdByUid === user.uid;
                const isConfirmingDelete = confirmDeleteVideoId === vid.videoId;
                const isDeleting = deletingVideoId === vid.videoId;
                const isSyncing = syncingVideoId === vid.videoId;
                const isLoop = isAvatarLoopVideo(vid);
                const clipKind = inferHoloBoxClipKind(vid);
                const autoRepeat =
                  isLoop && (clipKind === 'scene' ? vid.duration === '5s' : isRepeatingLoopClipKind(clipKind));
                const isMudra = clipKind !== 'scene' && isMudraClipKind(clipKind);

                return (
                  <article
                    key={vid.videoId}
                    className="liquid-glass flex flex-col justify-between overflow-hidden"
                  >
                    <div>
                      <div
                        className={`aspect-video relative flex items-center justify-center overflow-hidden ${
                          isLoop ? 'holobox-pure-canvas border-b border-amber-200/12' : 'bg-[#0b0304]'
                        }`}
                      >
                        {vid.status === 'completed' && safeHref ? (
                          isPlaying ? (
                            <PersistentVideoPlayer
                              videoUrl={vid.videoUrl}
                              cacheKeys={[vid.videoId]}
                              title={vid.title}
                              loop={autoRepeat}
                              autoPlay={autoRepeat}
                              muted={autoRepeat}
                              controls
                              lightBackground={isLoop}
                              firebaseUser={user}
                              restoreMeta={{
                                videoTitle: vid.title,
                              }}
                              onConnectDrive={
                                isDriveOwner
                                  ? () => handleConnectGoogleDrive(DRIVE_TARGET_ACCOUNT_EMAIL)
                                  : undefined
                              }
                            />
                          ) : (
                            <button
                              type="button"
                              onClick={() => setActivePlaybackVideoId(vid.videoId)}
                              className="flex items-center gap-2 px-4 py-2 rounded-full bg-stone-900/90 text-stone-100 border border-amber-200/20 text-xs font-medium cursor-pointer"
                            >
                              <Play className="w-4 h-4 text-amber-400" />
                              <span>Play</span>
                            </button>
                          )
                        ) : vid.status === 'generating' ? (
                          <div className={`text-center px-6 space-y-2.5 ${isLoop ? 'text-stone-700' : 'text-stone-300'}`}>
                            <Loader2 className="w-6 h-6 animate-spin mx-auto text-amber-500" />
                            <p className="text-xs">Rendering video...</p>
                            {canDelete && (
                              <button
                                type="button"
                                disabled={cancellingVideoId === vid.videoId}
                                onClick={() => handleCancelStuckArchiveVideo(vid)}
                                className="px-3 py-1.5 liquid-btn-primary text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                              >
                                {cancellingVideoId === vid.videoId ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <RefreshCw className="w-3 h-3" />
                                )}
                                <span>Cancel</span>
                              </button>
                            )}
                          </div>
                        ) : (
                          <div className="text-center px-6 text-stone-300 space-y-1.5">
                            <AlertCircle className="w-6 h-6 mx-auto text-red-400" />
                            <p className="text-xs font-medium text-red-300">
                              Did not finish
                            </p>
                          </div>
                        )}
                      </div>

                      <div className="p-6 space-y-2">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs text-stone-400 font-mono tabular-nums">
                          <span>
                            {isLoop
                              ? `${formatClipKindLabel(clipKind, vid.variantIndex)} (${vid.duration})`
                              : vid.duration === 'assembled'
                                ? 'Introduction Film'
                                : vid.duration === 'uploaded'
                                  ? 'Uploaded'
                                  : vid.duration}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{vid.aspectRatio}</span>
                          <span aria-hidden="true">·</span>
                          <span className={isDriveBacked ? 'text-emerald-400 font-sans font-medium' : ''}>
                            {isDriveBacked ? 'Google Drive' : vid.resolution}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="font-sans">{formatTimestamp(vid.createdAt)}</span>
                        </div>

                        <h3 className="text-lg font-semibold text-stone-100">
                          {vid.title}
                        </h3>

                        {isMudra && vid.status === 'completed' && (
                          <p
                            className={`text-[11px] font-medium ${
                              vid.scholarReviewStatus === 'approved'
                                ? 'text-emerald-400'
                                : vid.scholarReviewStatus === 'needs_revision'
                                  ? 'text-red-400'
                                  : 'text-amber-400'
                            }`}
                          >
                            {vid.scholarReviewStatus === 'approved'
                              ? `Scholar Approved${vid.scholarReviewedBy ? ` · ${vid.scholarReviewedBy}` : ''}`
                              : vid.scholarReviewStatus === 'needs_revision'
                                ? 'Mudra Needs Revision (see HoloBox Clips)'
                                : 'Pending Scholar Mudra Review (inspect in HoloBox Clips)'}
                          </p>
                        )}

                        {vid.characterNames.length > 0 && (
                          <p className="text-xs text-stone-400">
                            {vid.characterNames.join(' · ')}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="px-6 py-4 border-t border-amber-200/10 bg-black/25 space-y-2.5 text-xs text-stone-400">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <span className="truncate font-medium text-stone-200">
                          {vid.createdByName}
                        </span>

                        {!isConfirmingDelete && (
                          <div className="flex flex-wrap items-center gap-3.5">
                            {vid.status === 'completed' &&
                              isLocalStream &&
                              canDelete &&
                              (driveState.connected || isDriveOwner) && (
                              <button
                                type="button"
                                disabled={isSyncing || isSyncingAll}
                                onClick={() => void handleSaveArchiveVideoToDrive(vid)}
                                className="inline-flex items-center gap-1 text-emerald-400 font-medium hover:underline whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                              >
                                {isSyncing ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                ) : (
                                  <CloudUpload className="w-3.5 h-3.5" />
                                )}
                                <span>{isSyncing ? 'Saving...' : 'Save to Drive'}</span>
                              </button>
                            )}

                            {vid.status === 'completed' && safeHref && (
                              embedUrl ? (
                                <a
                                  href={vid.videoUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 text-amber-400 font-medium hover:underline whitespace-nowrap shrink-0"
                                >
                                  <ExternalLink className="w-3.5 h-3.5" />
                                  <span>{isDriveBacked ? 'Open in Drive' : 'Open'}</span>
                                </a>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() =>
                                    void triggerPersistentVideoDownload({
                                      videoUrl: vid.videoUrl,
                                      cacheKeys: [vid.videoId, extractStreamFileKey(vid.videoUrl)],
                                      fileName: `${vid.videoId}_heritage_hall.mp4`,
                                    })
                                  }
                                  className="inline-flex items-center gap-1 text-amber-400 font-medium hover:underline whitespace-nowrap shrink-0 cursor-pointer"
                                >
                                  <Download className="w-3.5 h-3.5" />
                                  <span>Download</span>
                                </button>
                              )
                            )}

                            {canDelete && (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteVideoId(vid.videoId)}
                                className="inline-flex items-center gap-1 text-red-400 font-medium hover:text-red-300 whitespace-nowrap shrink-0 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                                <span>Delete</span>
                              </button>
                            )}
                          </div>
                        )}
                      </div>

                      {canDelete && isConfirmingDelete && (
                        <div className="pt-2.5 border-t border-amber-200/12 space-y-2.5">
                          <p className="text-[11px] text-stone-300 leading-relaxed">
                            {isDriveBacked
                              ? `Remove from Studio? The permanent backup in ${DRIVE_TARGET_ACCOUNT_EMAIL}'s Google Drive folder stays saved.`
                              : isLocalStream && vid.status === 'completed'
                                ? `This video is not backed up to ${DRIVE_TARGET_ACCOUNT_EMAIL}'s Google Drive yet.`
                                : 'Remove this video from Studio?'}
                          </p>
                          <div className="flex flex-wrap items-center gap-2">
                            {isLocalStream &&
                            vid.status === 'completed' &&
                            (driveState.connected || isDriveOwner) ? (
                              <>
                                <button
                                  type="button"
                                  disabled={isDeleting}
                                  onClick={() => void handleDeleteVideo(vid, true)}
                                  className="px-3 py-1.5 rounded-lg text-xs font-semibold text-emerald-200 bg-emerald-950/70 border border-emerald-400/55 hover:bg-emerald-900/75 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                                >
                                  {isDeleting ? (
                                    <Loader2 className="w-3 h-3 animate-spin" />
                                  ) : (
                                    <CloudUpload className="w-3 h-3" />
                                  )}
                                  <span>
                                    {isDeleting
                                      ? 'Backing up...'
                                      : 'Back Up to Drive & Remove'}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  disabled={isDeleting}
                                  onClick={() => void handleDeleteVideo(vid, false)}
                                  className="px-3 py-1.5 rounded-lg text-xs font-medium text-red-200 bg-red-950/70 border border-red-400/55 hover:bg-red-900/75 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                                >
                                  Remove Without Backup
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                disabled={isDeleting}
                                onClick={() => void handleDeleteVideo(vid, false)}
                                className="px-3 py-1.5 rounded-lg text-xs font-semibold liquid-btn-secondary whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                              >
                                {isDeleting ? 'Removing...' : 'Remove from Studio'}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={isDeleting}
                              onClick={() => setConfirmDeleteVideoId(null)}
                              className="px-2 py-1 text-stone-400 hover:text-stone-100 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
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


