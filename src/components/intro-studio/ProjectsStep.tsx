import React, { useMemo, useState } from 'react';
import {
  Check,
  Film,
  Loader2,
  Plus,
  Settings2,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import {
  CanonicalCharacter,
  CATEGORY_OPTIONS,
  MAX_PROJECT_CHARACTERS,
  ProjectWithClips,
  VideoAspectRatio,
  VideoCategory,
  VideoProject,
  VideoResolution,
  VISUAL_PRESET_OPTIONS,
  VisualPreset,
} from '../../types';
import { ResilientImage } from '../ResilientImage';
import { TARGET_LENGTH_OPTIONS } from './types';

export interface ProjectFormValues {
  title: string;
  description: string;
  category: VideoCategory;
  visualPreset: VisualPreset;
  aspectRatio: VideoAspectRatio;
  resolution: VideoResolution;
  targetDurationSec: number;
  characterIds: string[];
}

interface ProjectsStepProps {
  projects: ProjectWithClips[];
  characters: CanonicalCharacter[];
  resolvedProjectFilmUrls: Record<string, string>;
  isAdmin: boolean;
  currentUserUid: string;
  isCreating: boolean;
  isSavingSettings: boolean;
  onOpenProject: (projectId: string) => void;
  onCreateProject: (values: ProjectFormValues) => Promise<void>;
  onUpdateProjectSettings: (projectId: string, values: ProjectFormValues) => Promise<void>;
  onDeleteProject: (project: VideoProject) => Promise<void>;
}

const DEFAULT_FORM: ProjectFormValues = {
  title: '',
  description: '',
  category: 'livermore_temple_history',
  visualPreset: 'sandstone_deepam_cinema',
  aspectRatio: '16:9',
  resolution: '1080p',
  targetDurationSec: 120,
  characterIds: [],
};

export const ProjectsStep: React.FC<ProjectsStepProps> = ({
  projects,
  characters,
  resolvedProjectFilmUrls,
  isAdmin,
  currentUserUid,
  isCreating,
  isSavingSettings,
  onOpenProject,
  onCreateProject,
  onUpdateProjectSettings,
  onDeleteProject,
}) => {
  const [modalMode, setModalMode] = useState<'create' | 'edit' | null>(null);
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [form, setForm] = useState<ProjectFormValues>(DEFAULT_FORM);
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const characterById = useMemo(
    () => new Map(characters.map((c) => [c.charId, c])),
    [characters]
  );

  const toggleCharacterId = (charId: string) => {
    setForm((prev) => {
      if (prev.characterIds.includes(charId)) {
        return {
          ...prev,
          characterIds: prev.characterIds.filter((id) => id !== charId),
        };
      }
      if (prev.characterIds.length >= MAX_PROJECT_CHARACTERS) return prev;
      return {
        ...prev,
        characterIds: [...prev.characterIds, charId],
      };
    });
  };

  const openCreateModal = () => {
    setForm({ ...DEFAULT_FORM, characterIds: [] });
    setEditingProjectId(null);
    setModalMode('create');
  };

  const openEditModal = (project: VideoProject) => {
    const validIds = Array.isArray(project.characterIds)
      ? project.characterIds.filter((id) => characterById.has(id))
      : [];
    setForm({
      title: project.title,
      description: project.description || '',
      category: project.category,
      visualPreset: project.visualPreset,
      aspectRatio: project.aspectRatio,
      resolution: project.resolution,
      targetDurationSec: project.targetDurationSec || 120,
      characterIds: validIds,
    });
    setEditingProjectId(project.projectId);
    setModalMode('edit');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.title.trim()) return;
    if (modalMode === 'create') {
      await onCreateProject(form);
      setModalMode(null);
    } else if (modalMode === 'edit' && editingProjectId) {
      await onUpdateProjectSettings(editingProjectId, form);
      setModalMode(null);
    }
  };

  const handleConfirmDelete = async (project: VideoProject) => {
    setDeletingProjectId(project.projectId);
    try {
      await onDeleteProject(project);
      setConfirmDeleteId(null);
    } finally {
      setDeletingProjectId(null);
    }
  };

  return (
    <div className="space-y-8">
      {/* Header matching Character Catalog */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pb-5 border-b border-amber-200/12">
        <div>
          <h2 className="text-3xl lg:text-4xl font-semibold text-stone-100">
            Introduction Videos
          </h2>
        </div>

        {isAdmin && (
          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={openCreateModal}
              className="px-4 py-2 text-xs font-semibold liquid-btn-primary flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New Project</span>
            </button>
          </div>
        )}
      </div>

      {/* Introduction Videos Gallery Grid (Character Catalog style) */}
      {projects.length === 0 ? (
        <div className="liquid-glass p-12 text-center space-y-4">
          <Film className="w-8 h-8 text-stone-500 mx-auto" />
          <h3 className="text-lg font-semibold text-stone-100">
            {isAdmin ? 'No Introduction Videos Yet' : 'No Introduction Video Project Assigned Yet'}
          </h3>
          {isAdmin ? (
            <button
              type="button"
              onClick={openCreateModal}
              className="px-5 py-2.5 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New Project</span>
            </button>
          ) : (
            <p className="text-sm text-stone-400 max-w-md mx-auto">
              Ask a Core Admin to assign you an Introduction Video project before editing scenes or generating clips.
            </p>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
          {projects.map(({ project, clips }) => {
            const canManage = isAdmin;
            const resolvedFilmUrl =
              resolvedProjectFilmUrls[project.projectId] || project.renderedVideoUrl || '';
            const hasFullVideo = Boolean(project.renderedVideoUrl && resolvedFilmUrl);
            const hasAnySceneProgress = clips.some(
              (c) => (c.status === 'completed' && Boolean(c.videoUrl)) || c.status === 'generating'
            );

            return (
              <article
                key={project.projectId}
                className="liquid-glass flex flex-col overflow-hidden group hover:border-amber-400/40 transition-all"
              >
                {/* Video Preview Stage (Full-width, clean — video only or work-in-progress placeholder) */}
                <button
                  type="button"
                  onClick={() => onOpenProject(project.projectId)}
                  className="relative aspect-video w-full bg-black border-b border-amber-200/12 overflow-hidden flex items-center justify-center text-left cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
                  aria-label={`Open ${project.title}`}
                >
                  {hasFullVideo ? (
                    <video
                      key={`${project.renderedVideoUrl}_${project.renderVersion}`}
                      src={resolvedFilmUrl}
                      muted
                      loop
                      playsInline
                      preload="metadata"
                      onMouseEnter={(e) => {
                        void e.currentTarget.play().catch(() => {});
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.pause();
                        e.currentTarget.currentTime = 0;
                      }}
                      className="w-full h-full object-contain bg-black"
                    />
                  ) : (
                    <div className="w-full h-full flex flex-col items-center justify-center gap-2.5 p-6 text-center bg-gradient-to-b from-[#17090b] to-[#0b0405]">
                      <Film className="w-7 h-7 text-stone-500/80" />
                      <div className="space-y-0.5">
                        <p className="text-sm font-medium text-stone-200">
                          {hasAnySceneProgress ? 'Work in progress' : 'No video generated yet'}
                        </p>
                        <p className="text-xs text-stone-500">
                          {hasAnySceneProgress ? 'Full video not exported yet' : 'Work in progress'}
                        </p>
                      </div>
                    </div>
                  )}
                </button>

                {/* Project Title Row directly underneath the video */}
                <div className="px-5 py-4 flex items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => onOpenProject(project.projectId)}
                    className="min-w-0 flex-1 text-left cursor-pointer focus:outline-none space-y-1.5"
                  >
                    <h3 className="text-lg font-serif font-semibold text-stone-100 group-hover:text-amber-200 transition-colors leading-snug line-clamp-2">
                      {project.title}
                    </h3>
                    {Array.isArray(project.characterIds) && project.characterIds.length > 0 && (() => {
                      const projectChars = project.characterIds
                        .map((id) => characterById.get(id))
                        .filter((c): c is CanonicalCharacter => Boolean(c));
                      if (projectChars.length === 0) return null;
                      return (
                        <div className="flex items-center gap-2 min-w-0">
                          <div className="flex -space-x-1.5 shrink-0">
                            {projectChars.slice(0, 4).map((c) => (
                              <div
                                key={c.charId}
                                className="w-5 h-5 rounded-full holobox-pure-canvas border border-amber-300/40 overflow-hidden"
                              >
                                <ResilientImage
                                  src={c.imageUrl}
                                  alt={c.name}
                                  className="w-full h-full object-cover object-top"
                                />
                              </div>
                            ))}
                          </div>
                          <span className="text-[11px] text-stone-400 truncate">
                            {projectChars.map((c) => c.name).join(', ')}
                          </span>
                        </div>
                      );
                    })()}
                  </button>

                  {canManage && (
                    <div className="flex items-center gap-1 shrink-0">
                      {confirmDeleteId === project.projectId ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={deletingProjectId === project.projectId}
                            onClick={() => void handleConfirmDelete(project)}
                            className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-red-950/75 hover:bg-red-900/80 border border-red-400/60 text-red-200 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                          >
                            {deletingProjectId === project.projectId ? 'Deleting...' : 'Delete'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="px-1.5 py-1 text-[11px] text-stone-400 hover:text-stone-100 whitespace-nowrap cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => openEditModal(project)}
                            title="Project settings"
                            aria-label={`Settings for ${project.title}`}
                            className="p-1.5 rounded-lg text-stone-500 hover:text-stone-100 hover:bg-white/6 transition-colors cursor-pointer"
                          >
                            <Settings2 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(project.projectId)}
                            title="Delete project"
                            aria-label={`Delete ${project.title}`}
                            className="p-1.5 rounded-lg text-stone-500 hover:text-red-300 hover:bg-red-500/10 transition-colors cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Create / Edit Project Modal */}
      {modalMode && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-md flex items-center justify-center p-4">
          <div className="liquid-glass w-full max-w-2xl max-h-[90vh] overflow-y-auto p-6 sm:p-7 space-y-5">
            <div className="flex items-center justify-between pb-3 border-b border-white/10">
              <h3 className="text-xl font-semibold text-stone-100">
                {modalMode === 'create' ? 'New Project' : 'Project Settings'}
              </h3>
              <button
                type="button"
                onClick={() => setModalMode(null)}
                className="p-1.5 rounded-lg text-stone-400 hover:text-stone-100 hover:bg-white/6 cursor-pointer"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-stone-300 mb-1.5">
                  Project Title
                </label>
                <input
                  type="text"
                  required
                  minLength={2}
                  maxLength={120}
                  value={form.title}
                  onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
                  placeholder="e.g., Welcome to the Hindu Heritage Hall"
                  className="w-full px-3.5 py-2.5 text-sm liquid-input"
                  autoFocus
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-300 mb-1.5">
                  Brief Synopsis (optional)
                </label>
                <textarea
                  rows={3}
                  maxLength={1000}
                  value={form.description}
                  onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                  placeholder="Describe the story or visitor journey this video introduces..."
                  className="w-full px-3.5 py-2.5 text-sm liquid-input resize-none"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-stone-300 mb-1.5">
                    Category
                  </label>
                  <select
                    value={form.category}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, category: e.target.value as VideoCategory }))
                    }
                    className="w-full px-3.5 py-2.5 text-sm liquid-input"
                  >
                    {CATEGORY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value} className="bg-[#140709] text-stone-100">
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-stone-300 mb-1.5">
                    Visual Direction
                  </label>
                  <select
                    value={form.visualPreset}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, visualPreset: e.target.value as VisualPreset }))
                    }
                    className="w-full px-3.5 py-2.5 text-sm liquid-input"
                  >
                    {VISUAL_PRESET_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value} className="bg-[#140709] text-stone-100">
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-stone-300 mb-1.5">
                    Aspect Ratio
                  </label>
                  <select
                    value={form.aspectRatio}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, aspectRatio: e.target.value as VideoAspectRatio }))
                    }
                    className="w-full px-3 py-2.5 text-sm liquid-input"
                  >
                    <option value="16:9" className="bg-[#140709] text-stone-100">
                      16:9 Wide
                    </option>
                    <option value="9:16" className="bg-[#140709] text-stone-100">
                      9:16 HoloBox
                    </option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-stone-300 mb-1.5">
                    Resolution
                  </label>
                  <select
                    value={form.resolution}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, resolution: e.target.value as VideoResolution }))
                    }
                    className="w-full px-3 py-2.5 text-sm liquid-input"
                  >
                    <option value="720p" className="bg-[#140709] text-stone-100">
                      720p
                    </option>
                    <option value="1080p" className="bg-[#140709] text-stone-100">
                      1080p HD
                    </option>
                    <option value="4k" className="bg-[#140709] text-stone-100">
                      4K UHD
                    </option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-stone-300 mb-1.5">
                    Target Length
                  </label>
                  <select
                    value={form.targetDurationSec}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, targetDurationSec: Number(e.target.value) || 120 }))
                    }
                    className="w-full px-3 py-2.5 text-sm liquid-input"
                  >
                    {TARGET_LENGTH_OPTIONS.map((opt) => (
                      <option key={opt.sec} value={opt.sec} className="bg-[#140709] text-stone-100">
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Characters Needed for This Project */}
              <div className="space-y-2.5 pt-2 border-t border-white/10">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <label className="block text-xs font-medium text-stone-200">
                      Characters Needed for This Project
                      {modalMode === 'create' && characters.length > 0 && (
                        <span className="text-amber-400 ml-1">*</span>
                      )}
                    </label>
                    <p className="text-[11px] text-stone-400 mt-0.5">
                      Select every character this video will need. Assigned contributors can also
                      generate speaking &amp; listening loops for these characters.
                    </p>
                  </div>
                  {characters.length > 0 && (
                    <div className="flex items-center gap-2 shrink-0 text-[11px]">
                      <span className="font-mono tabular-nums text-amber-300">
                        {form.characterIds.length} selected
                      </span>
                      {form.characterIds.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setForm((f) => ({ ...f, characterIds: [] }))}
                          className="text-stone-400 hover:text-stone-200 cursor-pointer"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {characters.length === 0 ? (
                  <div className="p-4 rounded-xl bg-black/25 border border-white/10 text-xs text-stone-400 flex items-center gap-2.5">
                    <Users className="w-4 h-4 text-stone-500 shrink-0" />
                    <span>
                      No active characters in the catalog yet. You can add characters in Project
                      Settings later.
                    </span>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 max-h-56 overflow-y-auto pr-1">
                    {characters.map((char) => {
                      const isSelected = form.characterIds.includes(char.charId);
                      const atLimit =
                        !isSelected && form.characterIds.length >= MAX_PROJECT_CHARACTERS;
                      return (
                        <button
                          key={char.charId}
                          type="button"
                          disabled={atLimit}
                          onClick={() => toggleCharacterId(char.charId)}
                          className={`flex items-center gap-2.5 p-2 rounded-xl border text-left transition-all cursor-pointer disabled:opacity-45 ${
                            isSelected
                              ? 'border-amber-400/80 bg-amber-500/15 ring-1 ring-amber-400/35'
                              : 'border-white/10 bg-white/[0.03] hover:border-amber-300/40'
                          }`}
                        >
                          <div className="relative w-10 h-10 rounded-lg holobox-pure-canvas overflow-hidden shrink-0 border border-amber-200/20">
                            <ResilientImage
                              src={char.imageUrl}
                              alt={char.name}
                              className="w-full h-full object-cover object-top"
                            />
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="text-xs font-semibold text-stone-100 truncate">
                              {char.name}
                            </p>
                            <p className="text-[10px] text-stone-400 truncate">
                              {char.honorificRole}
                            </p>
                          </div>
                          <div
                            className={`w-4 h-4 rounded-md border flex items-center justify-center shrink-0 ${
                              isSelected
                                ? 'border-amber-400 bg-amber-400 text-[#1b0b0c]'
                                : 'border-white/25 bg-black/30'
                            }`}
                          >
                            {isSelected && <Check className="w-3 h-3 stroke-[2.5]" />}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="pt-3 flex items-center justify-between gap-2.5 border-t border-white/10">
                <span className="text-[11px] text-stone-400">
                  {modalMode === 'create' &&
                  characters.length > 0 &&
                  form.characterIds.length === 0
                    ? 'Select at least one character to start this project.'
                    : ''}
                </span>
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => setModalMode(null)}
                    className="px-4 py-2 text-xs font-medium liquid-btn-secondary cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={
                      isCreating ||
                      isSavingSettings ||
                      form.title.trim().length < 2 ||
                      (modalMode === 'create' &&
                        characters.length > 0 &&
                        form.characterIds.length === 0)
                    }
                    className="px-5 py-2 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-2 disabled:opacity-50 cursor-pointer"
                  >
                    {(isCreating || isSavingSettings) && (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    )}
                    <span>{modalMode === 'create' ? 'Create Project' : 'Save Settings'}</span>
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
