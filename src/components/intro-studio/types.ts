import { ShortClipDuration } from '../../types';

export type IntroStep = 'projects' | 'overview' | 'scenes' | 'characters' | 'prompt';

export interface FlowReferenceImage {
  id: string;
  dataUrl: string;
  label: string;
}

export interface FlowAgentSceneIdea {
  title: string;
  prompt: string;
  duration: ShortClipDuration;
}

export interface AiClipDurationEstimate {
  seconds: number;
  reason?: string;
  forPrompt: string;
}

export interface FlowAgentMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  suggestedTitle?: string;
  suggestedPrompt?: string;
  suggestedDuration?: ShortClipDuration;
  estimatedDurationSec?: number;
  durationReason?: string;
  changesMade?: string[];
  editInstruction?: string;
  action?: 'none' | 'apply_prompt' | 'generate_video' | 'reprompt_video' | 'quick_edit';
  actionNote?: string;
  sceneIdeas?: FlowAgentSceneIdea[];
  isError?: boolean;
}

export interface ClipRevisionEntry {
  revision: number;
  fileKey: string;
  videoUrl: string;
  resolvedUrl: string;
  kind?: 'generated' | 'ai_edit' | 'visual_edit';
  note?: string;
  interactionId?: string;
  durationSec?: number;
  createdAtMs?: number;
  isActive: boolean;
}

export interface StoredClipRevisionMeta {
  revision: number;
  fileKey: string;
  videoUrl: string;
  kind: 'generated' | 'ai_edit' | 'visual_edit';
  note?: string;
  interactionId?: string;
  durationSec?: number;
  createdAtMs: number;
}

const CLIP_REVISION_META_PREFIX = 'hhh_clip_revs_v1_';

export function parseRevisionFromFileKey(fileKey?: string | null): number | null {
  if (!fileKey) return null;
  const m = String(fileKey).match(/_v([0-9]+)$/);
  if (!m) return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) && n >= 1 ? n : null;
}

export function loadClipRevisionMeta(
  projectId: string,
  clipId: string
): StoredClipRevisionMeta[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(`${CLIP_REVISION_META_PREFIX}${projectId}_${clipId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is StoredClipRevisionMeta =>
        Boolean(item) &&
        typeof item.revision === 'number' &&
        typeof item.fileKey === 'string' &&
        typeof item.videoUrl === 'string'
    );
  } catch {
    return [];
  }
}

export function recordClipRevisionMeta(
  projectId: string,
  clipId: string,
  entry: StoredClipRevisionMeta
): void {
  if (typeof window === 'undefined') return;
  try {
    const existing = loadClipRevisionMeta(projectId, clipId).filter(
      (item) => item.revision !== entry.revision
    );
    const next = [entry, ...existing]
      .sort((a, b) => b.revision - a.revision)
      .slice(0, 40);
    window.localStorage.setItem(
      `${CLIP_REVISION_META_PREFIX}${projectId}_${clipId}`,
      JSON.stringify(next)
    );
  } catch {
    // Ignore storage quota errors
  }
}

export const SHORT_DURATIONS: ShortClipDuration[] = ['5s', '8s', '10s', '15s'];

export const TARGET_LENGTH_OPTIONS: Array<{ label: string; sec: number }> = [
  { label: '1:30 (Short Intro)', sec: 90 },
  { label: '2:00 (Standard Intro)', sec: 120 },
  { label: '3:00 (Extended Tour)', sec: 180 },
  { label: '5:00 (Full Documentary)', sec: 300 },
];

export const MAX_FLOW_REFERENCE_IMAGES = 4;

/**
 * Compresses a user-selected image file to a crisp JPEG data URL (max 1024px)
 * so Flow prompt attachments stay fast and within server payload limits.
 */
export async function compressReferenceImageFile(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) {
    throw new Error('Please choose a PNG, JPEG, or WebP image file.');
  }

  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Could not read image file.'));
      }
    };
    reader.onerror = () => reject(new Error('Could not read image file.'));
    reader.readAsDataURL(file);
  });

  return await new Promise<string>((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const maxSide = 1024;
        const scale = Math.min(1, maxSide / Math.max(img.width || 1, img.height || 1));
        const targetW = Math.max(1, Math.round((img.width || 1) * scale));
        const targetH = Math.max(1, Math.round((img.height || 1) * scale));
        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(rawDataUrl);
          return;
        }
        ctx.drawImage(img, 0, 0, targetW, targetH);
        const compressed = canvas.toDataURL('image/jpeg', 0.86);
        resolve(compressed);
      } catch (err) {
        reject(err instanceof Error ? err : new Error('Image processing failed.'));
      }
    };
    img.onerror = () => reject(new Error('Invalid image file.'));
    img.src = rawDataUrl;
  });
}
