import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  Check,
  ExternalLink,
  Plus,
  Search,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import {
  CanonicalCharacter,
  getCharacterImages,
  makeCharacterPoseRef,
  MAX_CLIP_POSE_REFS,
  resolveCharacterPoseBindings,
} from '../../types';
import { ResilientImage } from '../ResilientImage';

interface SceneCharactersStepProps {
  sceneTitle: string;
  selectedPoseRefs: string[];
  activeCharacters: CanonicalCharacter[];
  projectCharacterIds?: string[];
  onChangeSceneTitle: (next: string) => void;
  onChangeSelectedPoseRefs: (nextRefs: string[]) => void;
  onContinueToPrompt: () => void;
  onOpenCharacterCatalog: () => void;
}

export const SceneCharactersStep: React.FC<SceneCharactersStepProps> = ({
  sceneTitle,
  selectedPoseRefs,
  activeCharacters,
  projectCharacterIds,
  onChangeSceneTitle,
  onChangeSelectedPoseRefs,
  onContinueToPrompt,
  onOpenCharacterCatalog,
}) => {
  const [showCatalogModal, setShowCatalogModal] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  const selectedBindings = useMemo(
    () => resolveCharacterPoseBindings(selectedPoseRefs, activeCharacters),
    [selectedPoseRefs, activeCharacters]
  );

  const characterById = useMemo(
    () => new Map(activeCharacters.map((c) => [c.charId, c])),
    [activeCharacters]
  );

  const selectedCharIds = useMemo(
    () => new Set(selectedBindings.map((b) => b.charId)),
    [selectedBindings]
  );

  const projectCharIdSet = useMemo(
    () => new Set(projectCharacterIds || []),
    [projectCharacterIds]
  );

  const filteredCatalog = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const matched = !q
      ? activeCharacters
      : activeCharacters.filter(
          (c) =>
            c.name.toLowerCase().includes(q) ||
            c.honorificRole.toLowerCase().includes(q) ||
            c.visualDescription.toLowerCase().includes(q)
        );
    if (projectCharIdSet.size === 0) return matched;
    return [...matched].sort((a, b) => {
      const aIn = projectCharIdSet.has(a.charId) ? 0 : 1;
      const bIn = projectCharIdSet.has(b.charId) ? 0 : 1;
      return aIn - bIn;
    });
  }, [activeCharacters, searchQuery, projectCharIdSet]);

  const validPoseRefs = useMemo(
    () => selectedBindings.map((b) => b.refKey),
    [selectedBindings]
  );

  const handleAddCharacter = (char: CanonicalCharacter, poseIndex = 0) => {
    const refKey = makeCharacterPoseRef(char.charId, poseIndex);
    if (validPoseRefs.includes(refKey)) return;
    if (validPoseRefs.length >= MAX_CLIP_POSE_REFS) return;
    onChangeSelectedPoseRefs([...validPoseRefs, refKey]);
  };

  const handleRemoveRef = (refKey: string) => {
    onChangeSelectedPoseRefs(validPoseRefs.filter((r) => r !== refKey));
  };

  const handleSwitchPose = (oldRefKey: string, charId: string, nextPoseIdx: number) => {
    const nextRefKey = makeCharacterPoseRef(charId, nextPoseIdx);
    if (oldRefKey === nextRefKey) return;
    const withoutDup = selectedPoseRefs.filter((r) => r !== nextRefKey);
    const updated = withoutDup.map((r) => (r === oldRefKey ? nextRefKey : r));
    onChangeSelectedPoseRefs(updated);
  };

  return (
    <div className="space-y-6">
      {/* Compact Header */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div className="space-y-2 flex-1 max-w-xl">
          <p className="text-xs font-medium uppercase tracking-wider text-amber-300/80">
            Step 3 · Scene Cast
          </p>
          <input
            type="text"
            value={sceneTitle}
            maxLength={120}
            onChange={(e) => onChangeSceneTitle(e.target.value)}
            placeholder="Scene title..."
            className="w-full px-4 py-2.5 text-xl sm:text-2xl font-semibold text-stone-100 liquid-input rounded-xl transition-colors"
          />
          <p className="text-sm text-stone-400">
            Optional — add only the catalog characters who appear in this scene, or leave empty for
            scenery, crowds, or temple life ({selectedBindings.length} of {MAX_CLIP_POSE_REFS}{' '}
            selected).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            disabled={validPoseRefs.length >= MAX_CLIP_POSE_REFS}
            onClick={() => {
              setSearchQuery('');
              setShowCatalogModal(true);
            }}
            className="px-4 py-2.5 text-xs font-semibold liquid-btn-secondary inline-flex items-center gap-2 disabled:opacity-45 cursor-pointer"
          >
            <UserPlus className="w-3.5 h-3.5 text-amber-300" />
            <span>Add Character</span>
          </button>

          <button
            type="button"
            onClick={onContinueToPrompt}
            className="px-5 py-2.5 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-2 cursor-pointer"
          >
            <span>Continue to Prompt Studio</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Selected Characters ONLY */}
      {selectedBindings.length === 0 ? (
        <div className="liquid-glass p-12 sm:p-16 text-center flex flex-col items-center gap-4">
          <div className="w-12 h-12 rounded-2xl bg-amber-500/12 border border-amber-400/25 flex items-center justify-center text-amber-300">
            <Users className="w-6 h-6" />
          </div>
          <div className="max-w-md space-y-1.5">
            <h3 className="text-xl font-semibold text-stone-100">
              No catalog characters in this scene
            </h3>
            <p className="text-sm text-stone-400 leading-relaxed">
              Leave this empty for scenes without catalog characters (such as temple courtyards,
              villagers, or offerings), or pick only the characters who should appear.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
            <button
              type="button"
              onClick={onContinueToPrompt}
              className="px-5 py-2.5 text-sm font-semibold liquid-btn-primary inline-flex items-center gap-2 cursor-pointer"
            >
              <span>Continue without Characters</span>
              <ArrowRight className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setShowCatalogModal(true);
              }}
              className="px-4 py-2.5 text-sm font-medium liquid-btn-secondary inline-flex items-center gap-2 cursor-pointer"
            >
              <Plus className="w-4 h-4 text-amber-300" />
              <span>Add from Catalog</span>
            </button>
            <button
              type="button"
              onClick={onOpenCharacterCatalog}
              className="px-4 py-2.5 text-sm font-medium liquid-btn-secondary inline-flex items-center gap-1.5 cursor-pointer"
            >
              <span>Create New Character</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
          {selectedBindings.map((binding) => {
            const fullChar = characterById.get(binding.charId);
            const poses = fullChar ? getCharacterImages(fullChar) : [];
            return (
              <div
                key={binding.refKey}
                className="liquid-glass overflow-hidden flex flex-col justify-between"
              >
                <div className="relative aspect-[4/3] bg-[#0b0405] border-b border-white/8 overflow-hidden">
                  <ResilientImage
                    src={binding.imageUrl}
                    alt={binding.name}
                    className="w-full h-full object-contain bg-[#12080a]"
                  />
                  <button
                    type="button"
                    onClick={() => handleRemoveRef(binding.refKey)}
                    title="Remove from scene"
                    className="absolute top-3 right-3 p-2 rounded-lg bg-black/65 hover:bg-red-600/80 text-stone-200 hover:text-white backdrop-blur-sm transition-colors cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>

                <div className="p-4 space-y-3">
                  <div>
                    <h3 className="text-base font-semibold text-stone-100 truncate">
                      {binding.name}
                    </h3>
                    <p className="text-xs text-stone-400 truncate">
                      {binding.honorificRole}
                    </p>
                  </div>

                  {poses.length > 1 && (
                    <div>
                      <label className="block text-[11px] font-medium text-stone-400 mb-1">
                        Reference Pose
                      </label>
                      <select
                        value={binding.poseIndex}
                        onChange={(e) =>
                          handleSwitchPose(
                            binding.refKey,
                            binding.charId,
                            Number(e.target.value)
                          )
                        }
                        className="w-full px-3 py-1.5 text-xs liquid-input"
                      >
                        {poses.map((pose, idx) => (
                          <option
                            key={`${binding.charId}_${idx}`}
                            value={idx}
                            className="bg-[#140709] text-stone-100"
                          >
                            {pose.label || `Pose ${idx + 1}`}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
              </div>
            );
          })}

          {selectedPoseRefs.length < MAX_CLIP_POSE_REFS && (
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setShowCatalogModal(true);
              }}
              className="min-h-[240px] rounded-2xl border border-dashed border-amber-300/25 hover:border-amber-300/55 bg-white/[0.02] hover:bg-amber-500/[0.05] transition-all flex flex-col items-center justify-center gap-2 text-stone-300 hover:text-amber-200 cursor-pointer"
            >
              <UserPlus className="w-6 h-6 text-amber-300" />
              <span className="text-sm font-semibold">Add Another Character</span>
              <span className="text-xs text-stone-400">From Studio Catalog</span>
            </button>
          )}
        </div>
      )}

      {/* Catalog Picker Modal */}
      {showCatalogModal && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4">
          <div className="liquid-glass w-full max-w-3xl max-h-[86vh] flex flex-col overflow-hidden">
            {/* Modal Header */}
            <div className="p-5 border-b border-white/10 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-lg font-semibold text-stone-100">Add Character from Catalog</h3>
                <p className="text-xs text-stone-400">
                  {selectedPoseRefs.length} of {MAX_CLIP_POSE_REFS} slots used in this scene
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setShowCatalogModal(false);
                    onOpenCharacterCatalog();
                  }}
                  className="px-3 py-1.5 text-xs font-medium liquid-btn-secondary inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <span>New Character</span>
                  <ExternalLink className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() => setShowCatalogModal(false)}
                  className="p-1.5 rounded-lg text-stone-400 hover:text-stone-100 hover:bg-white/6 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Search */}
            <div className="px-5 py-3 border-b border-white/8">
              <div className="relative">
                <Search className="w-4 h-4 text-stone-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search characters by name or role..."
                  className="w-full pl-10 pr-4 py-2 text-sm liquid-input"
                  autoFocus
                />
              </div>
            </div>

            {/* Catalog List */}
            <div className="p-5 overflow-y-auto flex-1">
              {filteredCatalog.length === 0 ? (
                <div className="py-12 text-center text-sm text-stone-400">
                  {activeCharacters.length === 0
                    ? 'No characters in your Studio Catalog yet. Click "New Character" above to create one.'
                    : 'No characters match your search.'}
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3.5">
                  {filteredCatalog.map((char) => {
                    const poses = getCharacterImages(char);
                    const primaryImg = poses[0]?.url || char.imageUrl;
                    const isAdded = selectedCharIds.has(char.charId);
                    const atLimit = validPoseRefs.length >= MAX_CLIP_POSE_REFS;

                    return (
                      <button
                        key={char.charId}
                        type="button"
                        disabled={!isAdded && atLimit}
                        onClick={() => {
                          if (isAdded) {
                            onChangeSelectedPoseRefs(
                              validPoseRefs.filter((r) => r.split(':')[0] !== char.charId)
                            );
                          } else {
                            handleAddCharacter(char, 0);
                          }
                        }}
                        className={`text-left rounded-xl overflow-hidden border transition-all cursor-pointer disabled:opacity-45 ${
                          isAdded
                            ? 'border-amber-400/70 bg-amber-500/12'
                            : 'border-white/10 bg-white/[0.03] hover:border-amber-300/40'
                        }`}
                      >
                        <div className="relative aspect-square bg-[#12080a] overflow-hidden">
                          <ResilientImage
                            src={primaryImg}
                            alt={char.name}
                            className="w-full h-full object-contain"
                          />
                          {isAdded && (
                            <div className="absolute top-2 right-2 w-6 h-6 rounded-full bg-amber-400 text-[#1b0b0c] flex items-center justify-center shadow">
                              <Check className="w-3.5 h-3.5 stroke-[2.5]" />
                            </div>
                          )}
                        </div>
                        <div className="p-2.5">
                          <div className="flex items-center justify-between gap-1.5">
                            <p className="text-xs font-semibold text-stone-100 truncate">
                              {char.name}
                            </p>
                            {projectCharIdSet.has(char.charId) && (
                              <span className="text-[10px] font-medium text-amber-300 shrink-0">
                                Project
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-stone-400 truncate">
                            {char.honorificRole}
                          </p>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div className="px-5 py-3.5 border-t border-white/10 flex items-center justify-end">
              <button
                type="button"
                onClick={() => setShowCatalogModal(false)}
                className="px-5 py-2 text-xs font-semibold liquid-btn-primary cursor-pointer"
              >
                Done ({selectedPoseRefs.length} Selected)
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
