/**
 * Bharat Heritage Live — Studio 3D Evening Temple Override
 *
 * Mounts the exact Hindu Heritage Hall Studio 3D evening temple model
 * (/theme/studio-world.js + /theme/studio-world-assets/*) cleanly behind
 * both the Hologram and Kiosk screens, replacing any legacy distorted
 * canvas without disturbing kiosk.js, lifecycle.js, or hologram video playback.
 */

const WORLD_MODULE_URL = '/theme/studio-world.js';
const ASSETS_BASE = '/theme/studio-world-assets';

const STATION_ALIASES = {
  gate: 'gate',
  welcome: 'gate',
  entrance: 'gate',
  home: 'gate',
  threshold: 'threshold',
  languages: 'languages',
  language: 'languages',
  guides: 'guides',
  guide: 'guides',
  avatars: 'guides',
  avatar: 'guides',
  characters: 'guides',
  verses: 'verses',
  verse: 'verses',
  shloka: 'verses',
  stories: 'stories',
  story: 'stories',
  sanctum: 'sanctum',
  chat: 'sanctum',
  live: 'sanctum',
  session: 'sanctum',
  conversation: 'sanctum',
};

function resolveStation() {
  const body = document.body;
  const raw =
    (body && (body.dataset.temple || body.dataset.station || body.dataset.chamber)) ||
    (document.querySelector('[data-chamber]') &&
      document.querySelector('[data-chamber]').getAttribute('data-chamber')) ||
    '';
  const key = String(raw).trim().toLowerCase();
  if (STATION_ALIASES[key]) return STATION_ALIASES[key];

  const path = (window.location.pathname || '').toLowerCase();
  if (path.includes('avatar') || path.includes('guide')) return 'guides';
  if (path.includes('lang')) return 'languages';
  if (path.includes('verse')) return 'verses';
  if (path.includes('stor')) return 'stories';
  if (path.includes('chat') || path.includes('sanctum') || path.includes('session')) {
    return 'sanctum';
  }
  return 'gate';
}

function isVideoPlaybackActive() {
  const videos = document.querySelectorAll('video');
  for (const v of videos) {
    if (!v.paused && !v.ended && v.readyState >= 2) {
      const rect = v.getBoundingClientRect();
      if (rect.width > 80 && rect.height > 80) return true;
    }
  }
  return false;
}

function disableLegacyTempleCanvases() {
  const legacyBackdrops = document.querySelectorAll(
    '.temple-backdrop:not(#studio-temple-backdrop), #temple-backdrop:not(#studio-temple-backdrop)'
  );
  for (const el of legacyBackdrops) {
    el.style.display = 'none';
    el.style.visibility = 'hidden';
    el.style.opacity = '0';
    const canvases = el.querySelectorAll('canvas');
    for (const c of canvases) {
      try {
        const gl = c.getContext('webgl2') || c.getContext('webgl');
        gl?.getExtension('WEBGL_lose_context')?.loseContext();
      } catch {
        // Ignore if context is already lost or different type
      }
    }
  }

  // Also hide any direct body > canvas from legacy temple.js that is not ours or hologram video
  const directCanvases = document.querySelectorAll(
    'body > canvas:not([data-studio-temple-canvas="1"]):not(.hologram-canvas):not(.holobox-pure-canvas)'
  );
  for (const c of directCanvases) {
    c.style.display = 'none';
    try {
      const gl = c.getContext('webgl2') || c.getContext('webgl');
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    } catch {
      // Ignore
    }
  }
}

async function mountStudioTemple() {
  if (document.getElementById('studio-temple-backdrop')) return;
  if (!document.body) {
    await new Promise((resolve) =>
      document.addEventListener('DOMContentLoaded', resolve, { once: true })
    );
  }
  if (document.getElementById('studio-temple-backdrop')) return;

  // Clear any stale distorted temple-picture snapshot baked into body.style.background
  try {
    if (document.body.style.background && document.body.style.background.includes('data:image')) {
      document.body.style.background = '';
    }
    delete document.body.dataset.arriving;
    sessionStorage.removeItem('temple-picture');
  } catch {
    // Ignore storage access errors
  }

  const backdrop = document.createElement('div');
  backdrop.id = 'studio-temple-backdrop';
  backdrop.className = 'temple-backdrop studio-temple-backdrop is-loading';
  backdrop.setAttribute('aria-hidden', 'true');

  const canvas = document.createElement('canvas');
  canvas.setAttribute('data-studio-temple-canvas', '1');
  backdrop.appendChild(canvas);

  // Insert as first child of body so all page UI sits cleanly above it
  document.body.insertBefore(backdrop, document.body.firstChild);

  let currentStation = resolveStation();
  if (currentStation !== 'gate') {
    backdrop.classList.add('is-inside');
  }

  try {
    const version =
      new URL(import.meta.url).searchParams.get('v') || String(Date.now());
    const { createWorld } = await import(`${WORLD_MODULE_URL}?v=${encodeURIComponent(version)}`);

    const world = await createWorld(canvas, {
      station: currentStation,
      base: ASSETS_BASE,
      still: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    });

    backdrop.classList.remove('is-loading');
    backdrop.classList.add('is-ready');
    document.documentElement.setAttribute('data-studio-world-ready', '1');

    // Immediately hide & release any legacy distorted WebGL canvas (and re-check briefly in case temple.js mounts late)
    disableLegacyTempleCanvases();
    window.setTimeout(disableLegacyTempleCanvases, 300);
    window.setTimeout(disableLegacyTempleCanvases, 1200);
    window.setTimeout(disableLegacyTempleCanvases, 3000);

    const syncStation = () => {
      const next = resolveStation();
      if (next !== currentStation) {
        currentStation = next;
        backdrop.classList.toggle('is-inside', next !== 'gate');
        world.setPace(next === 'gate' ? 'full' : 'gentle');
        void world.goTo(next);
      }
      if (isVideoPlaybackActive()) {
        world.setPace('rest');
      } else {
        world.setPace(currentStation === 'gate' ? 'full' : 'gentle');
      }
    };

    const observer = new MutationObserver(() => {
      disableLegacyTempleCanvases();
      syncStation();
    });
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-temple', 'data-station', 'data-chamber', 'class'],
      childList: true,
      subtree: false,
    });

    document.addEventListener('play', syncStation, true);
    document.addEventListener('pause', syncStation, true);
    document.addEventListener('ended', syncStation, true);

    // Expose handle for debugging / external integrations
    window.__studioTempleWorld = world;

    // Save undistorted snapshot for smooth page transitions
    window.addEventListener('pagehide', () => {
      try {
        const snap = world.picture();
        if (snap && snap.image) {
          sessionStorage.setItem('temple-picture', snap.image);
        }
      } catch {
        // Ignore
      }
    });
  } catch (err) {
    console.warn('[studio-temple-override] Fallback to existing temple backdrop:', err);
    backdrop.remove();
  }
}

void mountStudioTemple();
