import React from 'react';

export type TempleIconName =
  | 'gate'
  | 'studio'
  | 'editing'
  | 'characters'
  | 'team'
  | 'livefeed'
  | 'languages'
  | 'guides'
  | 'verses'
  | 'stories'
  | 'sanctum';

/** Line icons drawn from temple architecture, matching the hologram and kiosk. */
const ICONS: Record<TempleIconName, React.ReactNode> = {
  gate: (
    <path d="M24 5v4M19 9h10l1.5 5h-13zM16 14h16l2 7H14zM12.5 21h23l2 9h-27zM9 30h30v12H9zM20 42v-7a4 4 0 0 1 8 0v7" />
  ),
  // Cinema camera with twin film reels
  studio: (
    <>
      <circle cx="16.5" cy="14" r="5.5" />
      <circle cx="29.5" cy="15.5" r="4" />
      <path d="M9 21h23v16H9zM32 25l9-4v16l-9-4M17 26.5l6.5 3.5-6.5 3.5z" />
    </>
  ),
  // Palm-leaf manuscript
  editing: <path d="M7 16h34v16H7zM7 12h34M7 36h34M12 24h.01M36 24h.01M17 21h14M17 24h14M17 27h9" />,
  // Seated figure on a lotus
  characters: (
    <>
      <circle cx="24" cy="14" r="4.5" />
      <path d="M21 9.500c0-3.500 6-3.500 6 0M24 19c-5 0-7 4-7.500 9M24 19c5 0 7 4 7.500 9M16.500 28 24 32l7.500-4M9 39c3-5 10-6 15-4 5-2 12-1 15 4-5 3-25 3-30 0z" />
    </>
  ),
  team: (
    <>
      <circle cx="24" cy="15" r="5" />
      <circle cx="10.500" cy="20" r="3.500" />
      <circle cx="37.500" cy="20" r="3.500" />
      <path d="M14 39c0-10 4-14 10-14s10 4 10 14zM4 36c0-6 2-9 7-9M44 36c0-6-2-9-7-9" />
    </>
  ),
  // The hologram cabinet
  livefeed: (
    <>
      <path d="M14 6h20v34H14zM10 40h28v3H10z" />
      <circle cx="24" cy="16" r="3.500" />
      <path d="M18 34c0-8 2-11 6-11s6 3 6 11" />
    </>
  ),
  // Engraved script tablet / language pillar
  languages: (
    <>
      <path d="M10 12h28M17 12v14M11 26h13M24 26c-1 6-4 10-11 12M16 26c2 5 5 9 10 11" />
      <path d="M28 20h10M33 16v22M27 32c2.5-1.5 5-4 6-7 1.5 3 3.5 5.5 6 7" />
    </>
  ),
  // Hologram sage figure with halo arch
  guides: (
    <>
      <path d="M10 41V24a14 14 0 0 1 28 0v17" />
      <circle cx="24" cy="18" r="4.2" />
      <path d="M16 39c0-7.5 3.5-11 8-11s8 3.5 8 11" />
    </>
  ),
  // Sacred shloka manuscript scroll
  verses: (
    <>
      <path d="M11 11h26v26H11zM7 15h4M7 33h4M37 15h4M37 33h4" />
      <path d="M16 19h16M16 24h16M16 29h10" />
    </>
  ),
  // Temple mandapa storybook pillars
  stories: (
    <>
      <path d="M8 14h32M11 14v22M24 14v22M37 14v22M7 36h34M12 10l12-4 12 4" />
    </>
  ),
  // Garbhagriha sanctum with hanging oil lamp flame
  sanctum: (
    <>
      <path d="M12 41V22a12 12 0 0 1 24 0v19M7 41h34" />
      <path d="M24 17c-2.8 3.2-4 5.4-4 7.6a4 4 0 0 0 8 0c0-2.2-1.2-4.4-4-7.6z" />
      <path d="M19 32h10l-1.5 5h-7z" />
    </>
  ),
};

export const TempleIcon: React.FC<{ name: TempleIconName }> = ({ name }) => (
  <svg className="temple-icon" viewBox="0 0 48 48" aria-hidden="true">
    {ICONS[name]}
  </svg>
);
