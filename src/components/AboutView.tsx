import React from 'react';
import { EffectiveStudioRole, formatStudioRoleLabel, STUDIO_OWNER_EMAIL } from '../types';

interface AboutViewProps {
  selfRole: EffectiveStudioRole | null;
}

interface RoleDefinition {
  id: EffectiveStudioRole;
  title: string;
  scope: string;
  summary: string;
  permissions: string[];
}

const STUDIO_ROLES: RoleDefinition[] = [
  {
    id: 'owner',
    title: 'Owner',
    scope: STUDIO_OWNER_EMAIL,
    summary:
      'Primary temple studio authority with exclusive control over member roles and Live Feed device configuration.',
    permissions: [
      'Assign or change any team member’s role (Core Admin, Admin, or Contributor).',
      'Configure and save Live Feed connection settings, including the Tailscale host and permanent Monitor Token.',
      'Full access to Live Feed viewing, interactive remote control, and device rebooting.',
      'Full access to Team management, Characters, Video Studio, and Editing.',
    ],
  },
  {
    id: 'core_admin',
    title: 'Core Admin',
    scope: 'Operations & Studio Leadership',
    summary:
      'Manages day-to-day operations, Live Feed hardware monitoring, and authorized team access.',
    permissions: [
      'Connect to the Hologram and Kiosk Live Feeds, take interactive control, and reboot both devices.',
      'Add, revoke, or restore authorized Gmail accounts on the Team roster.',
      'Create, edit, upload, review, and delete any studio character, video, or project.',
    ],
  },
  {
    id: 'admin',
    title: 'Admin',
    scope: 'Content & Production Lead',
    summary:
      'Oversees video production, editing workflows, and the canonical character catalog across the studio.',
    permissions: [
      'Create, edit, upload, and delete any video or multi-clip project across all studio members.',
      'Add, update, and manage canonical characters, portraits, and attire references.',
      'Review completed videos and record scholarly approval notes.',
      'View the Team roster (no access to Live Feed or Team edits).',
    ],
  },
  {
    id: 'contributor',
    title: 'Contributor',
    scope: 'Volunteer Creator',
    summary:
      'Creates heritage videos, assembles projects, and contributes characters for Livermore Shiva-Vishnu Temple.',
    permissions: [
      'Generate new videos and assemble multi-clip projects in Video Studio.',
      'Trim, edit, and refine clips in Video Editing.',
      'Add and browse canonical characters and record review notes on completed videos.',
      'Manage their own generated videos (cannot edit other members’ videos, manage the Team, or access Live Feed).',
    ],
  },
];

export const AboutView: React.FC<AboutViewProps> = ({ selfRole }) => {
  return (
    <div className="space-y-8">
      <header className="space-y-2 max-w-2xl">
        <div className="flex flex-wrap items-center gap-2 text-xs text-amber-400/90 font-medium">
          <span>Hindu Heritage Hall</span>
          {selfRole && (
            <>
              <span aria-hidden="true" className="text-stone-600">
                ·
              </span>
              <span className="text-stone-300">
                Your role: <strong className="font-semibold text-stone-100">{formatStudioRoleLabel(selfRole)}</strong>
              </span>
            </>
          )}
        </div>
        <h1 className="text-3xl sm:text-4xl font-semibold text-stone-100 tracking-tight text-balance">
          Studio Roles
        </h1>
        <p className="text-sm text-stone-400 leading-relaxed">
          What each role can access and manage inside the Hindu Heritage Hall studio.
        </p>
      </header>

      <section className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {STUDIO_ROLES.map((role) => {
          const isCurrent = selfRole === role.id;
          return (
            <article
              key={role.id}
              className={`liquid-glass p-7 flex flex-col gap-5 ${
                isCurrent ? 'ring-1 ring-amber-400/45' : ''
              }`}
            >
              <div className="space-y-1.5">
                <div className="flex items-baseline justify-between gap-3">
                  <h2 className="text-xl font-semibold text-stone-100">{role.title}</h2>
                  {isCurrent && (
                    <span className="text-xs font-medium text-amber-300 whitespace-nowrap shrink-0">
                      Current account
                    </span>
                  )}
                </div>
                <p className="text-xs text-stone-400 font-mono truncate">{role.scope}</p>
              </div>

              <p className="text-sm text-stone-300 leading-relaxed">{role.summary}</p>

              <ul className="pt-4 border-t border-amber-200/10 space-y-2.5 text-sm text-stone-300 leading-relaxed">
                {role.permissions.map((item) => (
                  <li key={item} className="flex items-start gap-2.5">
                    <span
                      aria-hidden="true"
                      className="mt-2 w-1 h-1 rounded-full bg-amber-400/80 shrink-0"
                    />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </article>
          );
        })}
      </section>
    </div>
  );
};
