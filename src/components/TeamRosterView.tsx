import React, { useMemo, useState } from 'react';
import { User } from 'firebase/auth';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Coins,
  Crown,
  Film,
  Globe2,
  Infinity as InfinityIcon,
  Loader2,
  Pencil,
  Shield,
  UserCheck,
  UserMinus,
  UserPlus,
  X,
} from 'lucide-react';
import {
  CreditRequest,
  DEFAULT_CONTRIBUTOR_CREDITS,
  EffectiveStudioRole,
  emailToMemberId,
  formatStudioRoleLabel,
  formatTimestamp,
  getEffectiveMemberCredits,
  isStudioOwnerMemberId,
  MemberSeatSlot,
  ProjectWithClips,
  STUDIO_OWNER_EMAIL,
  STUDIO_ROLE_OPTIONS,
  StudioMember,
  StudioRole,
  StudioWorkspace,
} from '../types';
import {
  assignContributorProject,
  assignMemberSeat,
  resolveCreditRequest,
  revokeMemberSeat,
  updateMemberCredits,
  updateMemberRole,
  updateSelfProfile,
} from '../services/studioService';

interface TeamRosterViewProps {
  user: User;
  isOwner: boolean;
  isCoreAdmin: boolean;
  isAdmin: boolean;
  selfRole: EffectiveStudioRole | null;
  studio: StudioWorkspace;
  selfMember: StudioMember | null;
  seats: MemberSeatSlot[];
  rosterMembers: Record<string, StudioMember>;
  projects: ProjectWithClips[];
  creditRequests: CreditRequest[];
  onRefresh: () => Promise<void>;
}

export const TeamRosterView: React.FC<TeamRosterViewProps> = ({
  user,
  isOwner,
  isCoreAdmin,
  isAdmin,
  selfRole,
  studio,
  selfMember,
  seats,
  rosterMembers,
  projects,
  creditRequests,
  onRefresh,
}) => {
  const activeSeats = useMemo(
    () => seats.filter((s) => s.occupied),
    [seats]
  );

  const nextAvailableSlot = useMemo(() => {
    const open = seats.find((s) => !s.occupied);
    if (open) return open.seatNumber;
    const highest = seats.reduce((max, s) => Math.max(max, s.seatNumber), 0);
    return highest + 1;
  }, [seats]);

  const selfCredits = useMemo(
    () => getEffectiveMemberCredits(selfRole, selfMember),
    [selfRole, selfMember]
  );

  const pendingCreditRequests = useMemo(
    () => creditRequests.filter((r) => r.status === 'pending'),
    [creditRequests]
  );

  const recentResolvedCreditRequests = useMemo(
    () => creditRequests.filter((r) => r.status !== 'pending').slice(0, 6),
    [creditRequests]
  );

  const projectTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of projects) {
      map.set(entry.project.projectId, entry.project.title);
    }
    return map;
  }, [projects]);

  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [inviteLocation, setInviteLocation] = useState('Livermore, CA');
  const [inviteRole, setInviteRole] = useState<StudioRole>('contributor');
  const [inviteUnlimited, setInviteUnlimited] = useState(false);
  const [inviteCredits, setInviteCredits] = useState(String(DEFAULT_CONTRIBUTOR_CREDITS));
  const [inviteProjectId, setInviteProjectId] = useState('');

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [updatingRoleSeat, setUpdatingRoleSeat] = useState<number | null>(null);
  const [assigningProjectMemberId, setAssigningProjectMemberId] = useState<string | null>(null);
  const [resolvingRequestId, setResolvingRequestId] = useState<string | null>(null);
  const [revokingSeat, setRevokingSeat] = useState<number | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Inline member credit editing state (Owner, Core Admin, Admin)
  const [editingCreditMemberId, setEditingCreditMemberId] = useState<string | null>(null);
  const [editCreditUnlimited, setEditCreditUnlimited] = useState(false);
  const [editCreditAmount, setEditCreditAmount] = useState(String(DEFAULT_CONTRIBUTOR_CREDITS));
  const [savingCreditMemberId, setSavingCreditMemberId] = useState<string | null>(null);

  // Self-profile state
  const [myName, setMyName] = useState(selfMember?.displayName || user.displayName || '');
  const [myLocation, setMyLocation] = useState(selfMember?.locationLabel || 'Remote');
  const [savingSelf, setSavingSelf] = useState(false);

  const handleAssignMember = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    setIsSubmitting(true);
    try {
      const resolvedRole: StudioRole = isOwner ? inviteRole : 'contributor';
      const parsedCredits = Math.max(0, Math.min(1000000, Math.round(Number(inviteCredits) || 0)));
      const effectiveUnlimited = resolvedRole !== 'contributor' || inviteUnlimited;

      await assignMemberSeat({
        adminUser: user,
        studio,
        seats,
        seatNumber: nextAvailableSlot,
        email: inviteEmail,
        displayName: inviteName,
        locationLabel: inviteLocation,
        role: resolvedRole,
        unlimitedCredits: effectiveUnlimited,
        creditBalance: effectiveUnlimited ? 0 : parsedCredits,
        assignedProjectId: resolvedRole === 'contributor' ? inviteProjectId : '',
      });
      const addedEmail = inviteEmail.trim().toLowerCase();
      setInviteEmail('');
      setInviteName('');
      setInviteUnlimited(false);
      setInviteCredits(String(DEFAULT_CONTRIBUTOR_CREDITS));
      setInviteProjectId('');
      await onRefresh();
      setFeedback({
        type: 'ok',
        text: `Authorized ${addedEmail} as ${formatStudioRoleLabel(resolvedRole)} (${
          effectiveUnlimited ? 'Unlimited credits' : `${parsedCredits} credits`
        }).`,
      });
    } catch (err: unknown) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to authorize member.',
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleAssignProject = async (seat: MemberSeatSlot, detail: StudioMember | undefined, projectId: string) => {
    if (!isCoreAdmin || !detail) return;
    setFeedback(null);
    setAssigningProjectMemberId(seat.memberId);
    try {
      await assignContributorProject({
        member: detail,
        projectId,
      });
      await onRefresh();
      const projLabel = projectId ? projectTitleById.get(projectId) || projectId : 'Unassigned';
      setFeedback({
        type: 'ok',
        text: projectId
          ? `Assigned ${seat.displayName} to "${projLabel}".`
          : `Removed project assignment for ${seat.displayName}.`,
      });
    } catch (err: unknown) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to assign project.',
      });
    } finally {
      setAssigningProjectMemberId(null);
    }
  };

  const handleResolveCreditRequest = async (
    req: CreditRequest,
    decision: 'approved' | 'declined'
  ) => {
    if (!isAdmin) return;
    setFeedback(null);
    setResolvingRequestId(req.requestId);
    try {
      const adminName = selfMember?.displayName || user.displayName || 'Studio Admin';
      await resolveCreditRequest({
        adminUser: user,
        adminName,
        request: req,
        decision,
      });
      await onRefresh();
      setFeedback({
        type: 'ok',
        text:
          decision === 'approved'
            ? `Approved +${req.requestedCredits} credits for ${req.requesterName}.`
            : `Declined credit request from ${req.requesterName}.`,
      });
    } catch (err: unknown) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to update credit request.',
      });
    } finally {
      setResolvingRequestId(null);
    }
  };

  const handleChangeMemberRole = async (seat: MemberSeatSlot, nextRole: StudioRole) => {
    if (!isOwner) return;
    setFeedback(null);
    setUpdatingRoleSeat(seat.seatNumber);
    try {
      await updateMemberRole({
        ownerUser: user,
        seat,
        newRole: nextRole,
      });
      await onRefresh();
      setFeedback({
        type: 'ok',
        text: `Updated ${seat.displayName} to ${formatStudioRoleLabel(nextRole)}.`,
      });
    } catch (err: unknown) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to update member role.',
      });
    } finally {
      setUpdatingRoleSeat(null);
    }
  };

  const handleStartEditCredits = (seat: MemberSeatSlot, detail?: StudioMember) => {
    const memberRole: StudioRole =
      detail?.role || (seat.role !== 'none' ? seat.role : 'contributor');
    const eff = getEffectiveMemberCredits(memberRole, detail);
    setEditingCreditMemberId(seat.memberId);
    setEditCreditUnlimited(eff.unlimited);
    setEditCreditAmount(String(eff.balance > 0 ? eff.balance : DEFAULT_CONTRIBUTOR_CREDITS));
    setFeedback(null);
  };

  const handleSaveMemberCredits = async (seat: MemberSeatSlot, detail?: StudioMember) => {
    if (!isAdmin) return;
    setFeedback(null);
    setSavingCreditMemberId(seat.memberId);
    try {
      const parsedBalance = Math.max(
        0,
        Math.min(1000000, Math.round(Number(editCreditAmount) || 0))
      );
      await updateMemberCredits({
        memberId: seat.memberId,
        unlimitedCredits: editCreditUnlimited,
        creditBalance: editCreditUnlimited ? 0 : parsedBalance,
        existingCreditsUsed: detail?.creditsUsed ?? 0,
      });
      setEditingCreditMemberId(null);
      await onRefresh();
      setFeedback({
        type: 'ok',
        text: `Updated video credits for ${seat.displayName} to ${
          editCreditUnlimited ? 'Unlimited' : `${parsedBalance} credits`
        }.`,
      });
    } catch (err: unknown) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to update member credits.',
      });
    } finally {
      setSavingCreditMemberId(null);
    }
  };

  const handleRevoke = async (seat: MemberSeatSlot) => {
    setFeedback(null);
    setRevokingSeat(seat.seatNumber);
    try {
      await revokeMemberSeat({
        adminUser: user,
        studio,
        seat,
      });
      await onRefresh();
      setFeedback({
        type: 'ok',
        text: `Revoked access for ${seat.displayName}. Studio access terminated immediately.`,
      });
    } catch (err: unknown) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to revoke access.',
      });
    } finally {
      setRevokingSeat(null);
    }
  };

  const handleSaveSelfProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selfMember) return;
    setSavingSelf(true);
    setFeedback(null);
    try {
      await updateSelfProfile({
        user,
        member: selfMember,
        displayName: myName,
        locationLabel: myLocation,
      });
      await onRefresh();
      setFeedback({ type: 'ok', text: 'Updated your profile.' });
    } catch (err: unknown) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to update profile.',
      });
    } finally {
      setSavingSelf(false);
    }
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pb-4 border-b border-amber-200/12">
        <div className="space-y-1">
          <h2 className="text-3xl lg:text-4xl font-semibold text-stone-100">
            Team
          </h2>
          {selfRole && (
            <p className="text-xs text-stone-400">
              Your access level:{' '}
              <span className="font-semibold text-amber-300">
                {formatStudioRoleLabel(selfRole)}
              </span>
              {' · '}
              Video Credits:{' '}
              <span className="font-mono font-semibold text-amber-300">
                {selfCredits.unlimited
                  ? 'Unlimited'
                  : `${selfCredits.balance} remaining`}
              </span>
              {!selfCredits.unlimited && selfCredits.used > 0 ? (
                <span className="text-stone-500"> ({selfCredits.used} used)</span>
              ) : null}
            </p>
          )}
        </div>

        <div className="text-right shrink-0">
          <p className="text-3xl font-mono tabular-nums font-semibold text-stone-100">
            {studio.activeMemberCount}
          </p>
          <p className="text-xs text-stone-400">Active Members</p>
        </div>
      </div>

      {feedback && (
        <div
          className={`p-4 text-xs flex items-center gap-2.5 ${
            feedback.type === 'ok'
              ? 'liquid-banner-ok text-emerald-100'
              : 'liquid-banner-err text-red-100'
          }`}
        >
          {feedback.type === 'ok' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Self Profile Card */}
      {selfMember && (
        <section className="liquid-glass p-7 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Globe2 className="w-5 h-5 text-amber-400" />
              <h3 className="text-xl font-semibold text-stone-100">
                Your Profile
              </h3>
            </div>
            <div className="inline-flex items-center gap-2 text-xs text-stone-300">
              <Coins className="w-4 h-4 text-amber-400 shrink-0" />
              <span>
                Credits:{' '}
                <strong className="font-mono text-amber-300">
                  {selfCredits.unlimited
                    ? 'Unlimited'
                    : `${selfCredits.balance} remaining`}
                </strong>
                {!selfCredits.unlimited && selfCredits.used > 0
                  ? ` · ${selfCredits.used} used`
                  : ''}
              </span>
            </div>
          </div>
          <form
            onSubmit={handleSaveSelfProfile}
            className="grid grid-cols-1 sm:grid-cols-12 gap-4 items-end"
          >
            <div className="sm:col-span-5">
              <label className="block text-xs font-medium text-stone-300 mb-1.5">
                Name
              </label>
              <input
                type="text"
                required
                maxLength={80}
                value={myName}
                onChange={(e) => setMyName(e.target.value)}
                className="w-full px-4 py-2.5 text-sm liquid-input"
              />
            </div>
            <div className="sm:col-span-5">
              <label className="block text-xs font-medium text-stone-300 mb-1.5">
                Location
              </label>
              <input
                type="text"
                required
                maxLength={80}
                value={myLocation}
                onChange={(e) => setMyLocation(e.target.value)}
                placeholder="e.g., Livermore, CA"
                className="w-full px-4 py-2.5 text-sm liquid-input"
              />
            </div>
            <div className="sm:col-span-2">
              <button
                type="submit"
                disabled={savingSelf}
                className="w-full py-2.5 px-4 text-xs font-semibold liquid-btn-dark whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                {savingSelf ? 'Saving...' : 'Save'}
              </button>
            </div>
          </form>
        </section>
      )}

      {/* Credit Requests Queue (Owner, Core Admin, Admin) */}
      {isAdmin && (pendingCreditRequests.length > 0 || recentResolvedCreditRequests.length > 0) && (
        <section className="liquid-glass-warm p-6 sm:p-7 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <Coins className="w-5 h-5 text-amber-400" />
              <h3 className="text-xl font-semibold text-stone-100">
                Credit Requests
              </h3>
              {pendingCreditRequests.length > 0 && (
                <span className="text-xs font-mono font-semibold text-amber-300">
                  · {pendingCreditRequests.length} pending
                </span>
              )}
            </div>
            <span className="text-xs text-stone-400">
              Approving adds the requested credits directly to the contributor’s balance.
            </span>
          </div>

          {pendingCreditRequests.length > 0 ? (
            <div className="divide-y divide-amber-200/10 border border-amber-200/12 rounded-xl overflow-hidden bg-black/20">
              {pendingCreditRequests.map((req) => {
                const isBusy = resolvingRequestId === req.requestId;
                return (
                  <div
                    key={req.requestId}
                    className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2 text-sm">
                        <span className="font-semibold text-stone-100">
                          {req.requesterName}
                        </span>
                        <span className="text-stone-500">·</span>
                        <span className="font-mono font-semibold text-amber-300 tabular-nums">
                          +{req.requestedCredits} credits
                        </span>
                        {req.projectTitle && (
                          <>
                            <span className="text-stone-500">·</span>
                            <span className="text-xs text-stone-300 truncate">
                              {req.projectTitle}
                            </span>
                          </>
                        )}
                      </div>
                      {req.reason && (
                        <p className="text-xs text-stone-400 leading-relaxed">
                          &ldquo;{req.reason}&rdquo;
                        </p>
                      )}
                      <p className="text-[11px] text-stone-500">
                        Requested {formatTimestamp(req.createdAt)}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleResolveCreditRequest(req, 'approved')}
                        className="px-4 py-2 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
                      >
                        {isBusy ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Check className="w-3.5 h-3.5" />
                        )}
                        <span>Approve +{req.requestedCredits}</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleResolveCreditRequest(req, 'declined')}
                        className="px-3.5 py-2 text-xs font-medium liquid-btn-secondary text-stone-300 hover:text-red-300 inline-flex items-center gap-1 whitespace-nowrap cursor-pointer disabled:opacity-50"
                      >
                        <X className="w-3.5 h-3.5" />
                        <span>Decline</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="text-xs text-stone-400">No pending credit requests.</p>
          )}

          {recentResolvedCreditRequests.length > 0 && (
            <div className="pt-2 space-y-1.5">
              <p className="text-[11px] font-medium text-stone-400">Recent Decisions</p>
              <div className="space-y-1">
                {recentResolvedCreditRequests.map((req) => (
                  <div
                    key={req.requestId}
                    className="flex flex-wrap items-center justify-between gap-2 text-xs text-stone-400 py-1 border-t border-white/5"
                  >
                    <span>
                      <strong className="text-stone-200">{req.requesterName}</strong> ·{' '}
                      <span className="font-mono tabular-nums">+{req.requestedCredits}</span>
                      {req.projectTitle ? ` (${req.projectTitle})` : ''}
                    </span>
                    <span
                      className={
                        req.status === 'approved'
                          ? 'text-emerald-300 font-medium'
                          : 'text-red-300 font-medium'
                      }
                    >
                      {req.status === 'approved' ? 'Approved' : 'Declined'}
                      {req.reviewedByName ? ` by ${req.reviewedByName}` : ''}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Owner & Core Admin Add Member Form */}
      {isCoreAdmin && (
        <section className="liquid-glass-warm p-7 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <UserPlus className="w-5 h-5 text-amber-400" />
              <h3 className="text-xl font-semibold text-stone-100">
                Add Team Member
              </h3>
            </div>
            {!isOwner && (
              <p className="text-xs text-stone-400">
                Only Owner (<span className="font-mono text-amber-300/90">{STUDIO_OWNER_EMAIL}</span>) can assign or change roles.
              </p>
            )}
          </div>
          <form
            onSubmit={handleAssignMember}
            className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-4 items-end"
          >
            <div className="lg:col-span-3">
              <label className="block text-xs font-medium text-stone-300 mb-1.5">
                Gmail Address
              </label>
              <input
                type="email"
                required
                maxLength={120}
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                placeholder="volunteer@gmail.com"
                className="w-full px-4 py-2.5 text-sm liquid-input"
              />
            </div>

            <div className="lg:col-span-3">
              <label className="block text-xs font-medium text-stone-300 mb-1.5">
                Name
              </label>
              <input
                type="text"
                required
                maxLength={80}
                value={inviteName}
                onChange={(e) => setInviteName(e.target.value)}
                placeholder="Full name"
                className="w-full px-4 py-2.5 text-sm liquid-input"
              />
            </div>

            <div className="lg:col-span-2">
              <label className="block text-xs font-medium text-stone-300 mb-1.5">
                Location
              </label>
              <input
                type="text"
                required
                maxLength={80}
                value={inviteLocation}
                onChange={(e) => setInviteLocation(e.target.value)}
                placeholder="City"
                className="w-full px-4 py-2.5 text-sm liquid-input"
              />
            </div>

            <div className="lg:col-span-2">
              <label className="block text-xs font-medium text-stone-300 mb-1.5">
                Role
              </label>
              <select
                value={isOwner ? inviteRole : 'contributor'}
                disabled={!isOwner}
                onChange={(e) => setInviteRole(e.target.value as StudioRole)}
                className="w-full px-3 py-2.5 text-sm liquid-input disabled:opacity-60"
              >
                {STUDIO_ROLE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="lg:col-span-2">
              <div className="flex items-center justify-between mb-1.5">
                <label className="block text-xs font-medium text-stone-300">
                  Credits
                </label>
                {(isOwner ? inviteRole : 'contributor') === 'contributor' && (
                  <label className="inline-flex items-center gap-1 text-[11px] text-amber-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={inviteUnlimited}
                      onChange={(e) => setInviteUnlimited(e.target.checked)}
                      className="accent-amber-500"
                    />
                    <span>Unlimited</span>
                  </label>
                )}
              </div>
              {(isOwner ? inviteRole : 'contributor') !== 'contributor' || inviteUnlimited ? (
                <div className="w-full px-3 py-2.5 text-sm liquid-input text-amber-300 font-medium inline-flex items-center gap-1.5">
                  <InfinityIcon className="w-4 h-4 shrink-0" />
                  <span>Unlimited</span>
                </div>
              ) : (
                <input
                  type="number"
                  min={0}
                  max={1000000}
                  step={5}
                  value={inviteCredits}
                  onChange={(e) => setInviteCredits(e.target.value)}
                  className="w-full px-3 py-2.5 text-sm font-mono liquid-input"
                />
              )}
            </div>

            {(isOwner ? inviteRole : 'contributor') === 'contributor' && (
              <div className="lg:col-span-6">
                <label className="block text-xs font-medium text-stone-300 mb-1.5">
                  Assigned Introduction Video Project
                </label>
                <select
                  value={inviteProjectId}
                  onChange={(e) => setInviteProjectId(e.target.value)}
                  className="w-full px-3.5 py-2.5 text-sm liquid-input"
                >
                  <option value="" className="bg-[#140709] text-stone-100">
                    Unassigned (assign later)
                  </option>
                  {projects.map(({ project }) => (
                    <option
                      key={project.projectId}
                      value={project.projectId}
                      className="bg-[#140709] text-stone-100"
                    >
                      {project.title}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="lg:col-span-12 flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
              <p className="text-xs text-stone-400">
                {
                  STUDIO_ROLE_OPTIONS.find(
                    (opt) => opt.value === (isOwner ? inviteRole : 'contributor')
                  )?.description
                }
              </p>
              <button
                type="submit"
                disabled={isSubmitting}
                className="px-6 py-3 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                {isSubmitting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <UserCheck className="w-3.5 h-3.5" />
                )}
                <span>Authorize Member</span>
              </button>
            </div>
          </form>
        </section>
      )}

      {/* Authorized Members Table (Owner, Core Admin, and Admin for credit assignment) */}
      {isAdmin ? (
        <section className="liquid-glass overflow-hidden">
          <div className="px-5 py-4 border-b border-amber-200/12 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <h3 className="text-base font-semibold text-stone-100">
              Authorized Members
            </h3>
            <span className="text-xs text-stone-400">
              {isOwner
                ? 'Owner controls: manage roles, video credits, and roster access below'
                : isCoreAdmin
                  ? 'Assign contributor credits or manage access below'
                  : 'Admin controls: assign contributor video credits below'}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-amber-200/12 text-xs font-semibold text-stone-400">
                  <th className="py-4 px-5">Name</th>
                  <th className="py-4 px-5">Email</th>
                  <th className="py-4 px-5">Location</th>
                  <th className="py-4 px-5">Role</th>
                  <th className="py-4 px-5">Assigned Project</th>
                  <th className="py-4 px-5">Video Credits</th>
                  {isCoreAdmin && <th className="py-4 px-5 text-right">Action</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-amber-200/8 text-sm">
                {activeSeats.map((seat) => {
                  const detail = rosterMembers[seat.memberId];
                  const isOwnerSeat = isStudioOwnerMemberId(seat.memberId);
                  const isSelfSeat =
                    Boolean(user.email) && emailToMemberId(user.email!) === seat.memberId;
                  const memberRole: StudioRole =
                    detail?.role || (seat.role !== 'none' ? seat.role : 'contributor');
                  const isUpdatingThisRole = updatingRoleSeat === seat.seatNumber;
                  const canRevoke =
                    isCoreAdmin &&
                    !isOwnerSeat &&
                    !isSelfSeat &&
                    (isOwner || memberRole !== 'core_admin');

                  const effectiveCredits = getEffectiveMemberCredits(
                    isOwnerSeat ? 'owner' : memberRole,
                    detail
                  );
                  const canEditCredits = !isOwnerSeat && memberRole === 'contributor';
                  const isEditingThisCredits = editingCreditMemberId === seat.memberId;
                  const isSavingThisCredits = savingCreditMemberId === seat.memberId;

                  return (
                    <tr key={seat.seatNumber} className="hover:bg-amber-500/8 transition-colors">
                      <td className="py-4 px-5 font-medium text-stone-100">
                        {seat.displayName}
                      </td>
                      <td className="py-4 px-5 font-mono text-xs text-stone-400">
                        {detail?.email || 'Authorized'}
                      </td>
                      <td className="py-4 px-5 text-stone-300">
                        {seat.locationLabel}
                      </td>
                      <td className="py-4 px-5">
                        {isOwnerSeat ? (
                          <span className="inline-flex items-center gap-1.5 text-amber-300 font-semibold">
                            <Crown className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                            <span>Owner</span>
                          </span>
                        ) : isOwner ? (
                          <div className="inline-flex items-center gap-2">
                            <select
                              aria-label={`Role for ${seat.displayName}`}
                              value={memberRole}
                              disabled={isUpdatingThisRole || updatingRoleSeat !== null}
                              onChange={(e) =>
                                void handleChangeMemberRole(seat, e.target.value as StudioRole)
                              }
                              className="px-3 py-1.5 text-xs font-medium liquid-input cursor-pointer disabled:opacity-50"
                            >
                              {STUDIO_ROLE_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                            {isUpdatingThisRole && (
                              <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400 shrink-0" />
                            )}
                          </div>
                        ) : (
                          <span className="text-stone-200 font-medium">
                            {formatStudioRoleLabel(memberRole)}
                          </span>
                        )}
                      </td>
                      <td className="py-4 px-5">
                        {isOwnerSeat || memberRole !== 'contributor' ? (
                          <span className="text-xs text-stone-400">All Projects</span>
                        ) : isCoreAdmin && detail ? (
                          <div className="inline-flex items-center gap-2">
                            <select
                              aria-label={`Assigned intro project for ${seat.displayName}`}
                              value={detail.assignedProjectId || ''}
                              disabled={assigningProjectMemberId === seat.memberId}
                              onChange={(e) =>
                                void handleAssignProject(seat, detail, e.target.value)
                              }
                              className="max-w-[210px] px-2.5 py-1.5 text-xs font-medium liquid-input cursor-pointer disabled:opacity-50"
                            >
                              <option value="" className="bg-[#140709] text-stone-100">
                                Unassigned
                              </option>
                              {projects.map(({ project }) => (
                                <option
                                  key={project.projectId}
                                  value={project.projectId}
                                  className="bg-[#140709] text-stone-100"
                                >
                                  {project.title}
                                </option>
                              ))}
                            </select>
                            {assigningProjectMemberId === seat.memberId && (
                              <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400 shrink-0" />
                            )}
                          </div>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 text-xs text-stone-300">
                            <Film className="w-3.5 h-3.5 text-amber-400/80 shrink-0" />
                            <span>
                              {detail?.assignedProjectId
                                ? projectTitleById.get(detail.assignedProjectId) ||
                                  detail.assignedProjectId
                                : 'Unassigned'}
                            </span>
                          </span>
                        )}
                      </td>
                      <td className="py-4 px-5">
                        {!canEditCredits ? (
                          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-300/90">
                            <InfinityIcon className="w-3.5 h-3.5 shrink-0" />
                            <span>Unlimited</span>
                          </span>
                        ) : isEditingThisCredits ? (
                          <div className="flex flex-wrap items-center gap-2">
                            <label className="inline-flex items-center gap-1 text-xs text-amber-200 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={editCreditUnlimited}
                                onChange={(e) => setEditCreditUnlimited(e.target.checked)}
                                className="accent-amber-500"
                              />
                              <span>Unlimited</span>
                            </label>
                            {!editCreditUnlimited && (
                              <input
                                type="number"
                                min={0}
                                max={1000000}
                                step={5}
                                aria-label={`Credits for ${seat.displayName}`}
                                value={editCreditAmount}
                                onChange={(e) => setEditCreditAmount(e.target.value)}
                                className="w-24 px-2.5 py-1 text-xs font-mono liquid-input"
                              />
                            )}
                            <button
                              type="button"
                              disabled={isSavingThisCredits}
                              onClick={() => void handleSaveMemberCredits(seat, detail)}
                              className="p-1.5 text-emerald-300 hover:text-emerald-200 liquid-btn-secondary cursor-pointer disabled:opacity-50"
                              title="Save credits"
                            >
                              {isSavingThisCredits ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Check className="w-3.5 h-3.5" />
                              )}
                            </button>
                            <button
                              type="button"
                              disabled={isSavingThisCredits}
                              onClick={() => setEditingCreditMemberId(null)}
                              className="p-1.5 text-stone-400 hover:text-stone-200 liquid-btn-secondary cursor-pointer"
                              title="Cancel"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ) : (
                          <div className="inline-flex items-center gap-2.5 text-xs">
                            {effectiveCredits.unlimited ? (
                              <span className="inline-flex items-center gap-1.5 font-medium text-amber-300">
                                <InfinityIcon className="w-3.5 h-3.5 shrink-0" />
                                <span>Unlimited</span>
                              </span>
                            ) : (
                              <span className="font-mono tabular-nums text-stone-200">
                                <strong className="text-amber-300">
                                  {effectiveCredits.balance}
                                </strong>{' '}
                                left
                                {effectiveCredits.used > 0 ? (
                                  <span className="text-stone-500">
                                    {' '}
                                    ({effectiveCredits.used} used)
                                  </span>
                                ) : null}
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => handleStartEditCredits(seat, detail)}
                              className="inline-flex items-center gap-1 text-stone-400 hover:text-amber-300 cursor-pointer"
                              title={`Assign credits for ${seat.displayName}`}
                            >
                              <Pencil className="w-3 h-3" />
                              <span>Edit</span>
                            </button>
                          </div>
                        )}
                      </td>
                      {isCoreAdmin && (
                        <td className="py-4 px-5 text-right text-xs">
                          {isOwnerSeat ? (
                            <span className="text-amber-400/80 font-medium">Owner</span>
                          ) : isSelfSeat ? (
                            <span className="text-stone-500">You</span>
                          ) : !canRevoke ? (
                            <span className="text-stone-500">Owner Only</span>
                          ) : (
                            <button
                              type="button"
                              disabled={revokingSeat === seat.seatNumber}
                              onClick={() => handleRevoke(seat)}
                              className="inline-flex items-center gap-1 text-red-400 hover:underline font-medium whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              <UserMinus className="w-3.5 h-3.5" />
                              <span>
                                {revokingSeat === seat.seatNumber ? 'Revoking...' : 'Revoke'}
                              </span>
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ) : (
        <section className="liquid-glass p-7 space-y-2">
          <div className="flex items-center gap-2.5 text-stone-100">
            <Shield className="w-5 h-5 text-amber-400" />
            <h3 className="text-xl font-semibold">
              Private Roster ({studio.activeMemberCount} Members)
            </h3>
          </div>
          <p className="text-sm text-stone-400">
            Managed by the Studio Owner and Administrators.
          </p>
        </section>
      )}
    </div>
  );
};
