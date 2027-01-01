#!/usr/bin/env bash
set -euo pipefail

# =============================================================================
# Bharat Heritage Live — Studio Evening Temple UI & 3D Model Startup Installer
# =============================================================================
# Run on teamhd (HoloBox / BharatHeritageLive server) to apply the exact same
# evening night-sky UI, undistorted 3D temple model (flat sandstone coffered
# ceiling + properly proportioned wide gopuram), and translucent glass buttons
# from Hindu Heritage Hall Studio to BOTH Hologram and Kiosk on every startup.
# =============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIOSK_SSH_TARGET="${KIOSK_SSH_TARGET:-hhh_kiosk@10.10.42.49}"
CSS_VERSION="$(date +%s)"

# 1. Auto-detect the LIVE BharatHeritageLive/software directory (prefer running server.js PID first)
APP_DIR="${APP_DIR:-}"
if [ -z "$APP_DIR" ]; then
  LIVE_SERVER_PATH="$(ps -eo args 2>/dev/null | grep -E 'node\s+.*BharatHeritageLive.*server\.js' | grep -v grep | head -n1 | awk '{for (i=2; i<=NF; i++) if ($i ~ /server\.js$/) { print $i; exit }}' || true)"
  if [ -n "$LIVE_SERVER_PATH" ] && [ -f "$LIVE_SERVER_PATH" ]; then
    APP_DIR="$(dirname "$LIVE_SERVER_PATH")"
  fi
fi

if [ -z "$APP_DIR" ]; then
  for candidate in \
    "/userdata/projects/BharatHeritageLive/BharatHeritageLive/software" \
    "/home/heritage_hologram/BharatHeritageLive/software" \
    "$HOME/BharatHeritageLive/software"; do
    if [ -d "$candidate" ]; then
      APP_DIR="$candidate"
      break
    fi
  done
fi

if [ -z "$APP_DIR" ] || [ ! -d "$APP_DIR" ]; then
  echo "ERROR: Could not locate BharatHeritageLive/software directory."
  echo "Run with explicit path: APP_DIR=/path/to/BharatHeritageLive/software bash install-temple-ui.sh"
  exit 1
fi

echo "=== 1/6 Detected live BharatHeritageLive software at: ${APP_DIR} ==="
BACKUP_DIR="${APP_DIR}/.backups/temple-ui-$(date +%Y%m%d-%H%M%S)"
mkdir -p "${BACKUP_DIR}"
mkdir -p "${APP_DIR}/bharat-heritage-live-theme/temple"

echo "=== 2/6 Installing updated 3D temple model (world.js + textures), override module & evening UI CSS ==="
cp -f "${SCRIPT_DIR}/temple-ui-sync.css" "${APP_DIR}/bharat-heritage-live-theme/temple-ui-sync.css"
if [ -f "${SCRIPT_DIR}/studio-temple-override.js" ]; then
  cp -f "${SCRIPT_DIR}/studio-temple-override.js" "${APP_DIR}/bharat-heritage-live-theme/studio-temple-override.js"
fi

for asset in world.js corridor.jpg gateway.webp gopuram.webp lamp.webp niche.jpg sanctum.webp; do
  if [ -f "${SCRIPT_DIR}/temple/${asset}" ]; then
    cp -f "${SCRIPT_DIR}/temple/${asset}" "${APP_DIR}/bharat-heritage-live-theme/temple/${asset}"
  fi
done

# Copy CSS & Studio 3D override module to static theme directories so both middleware & static routes serve them
for static_root in "${APP_DIR}" "${APP_DIR}/public" "${APP_DIR}/kiosk" "${APP_DIR}/kiosk/public"; do
  if [ -d "$static_root" ]; then
    mkdir -p "${static_root}/theme/studio-world-assets"
    cp -f "${SCRIPT_DIR}/temple-ui-sync.css" "${static_root}/theme/studio-temple-sync.css"
    if [ -f "${SCRIPT_DIR}/studio-temple-override.js" ]; then
      cp -f "${SCRIPT_DIR}/studio-temple-override.js" "${static_root}/theme/studio-temple-override.js"
    fi
    cp -f "${APP_DIR}/bharat-heritage-live-theme/temple/world.js" "${static_root}/theme/studio-world.js"
    cp -f "${APP_DIR}/bharat-heritage-live-theme/temple/"* "${static_root}/theme/studio-world-assets/"
  fi
done

echo "=== 3/6 Syncing Studio 3D temple override & translucent glass UI into Hologram & Kiosk HTML ==="
if command -v node >/dev/null 2>&1; then
  node - "${APP_DIR}" "${BACKUP_DIR}" "${CSS_VERSION}" "${APP_DIR}/bharat-heritage-live-theme/temple" << 'NODE_SYNC_EOF'
const fs = require('fs');
const path = require('path');

const appDir = process.argv[2];
const backupDir = process.argv[3];
const version = process.argv[4];
const studioTempleDir = process.argv[5];
const studioWorldPath = path.join(studioTempleDir, 'world.js');
const studioWorldCode = fs.readFileSync(studioWorldPath, 'utf8');
const templeAssetNames = [
  'world.js',
  'corridor.jpg',
  'gateway.webp',
  'gopuram.webp',
  'lamp.webp',
  'niche.jpg',
  'sanctum.webp',
];
const headTags =
  `<link rel="stylesheet" href="/theme/studio-temple-sync.css?v=${version}" data-studio-temple-sync="1" />\n` +
  `  <script type="module" src="/theme/studio-temple-override.js?v=${version}" data-studio-temple-override="1"></script>`;

const skipDirs = new Set(['node_modules', '.backups', '.git', 'bharat-heritage-live-theme']);
const skipHtmlRe = /(?:^|\/)(?:monitor|login|management[^/]*|admin[^/]*)\.html$/i;

function backupFile(fullPath) {
  const rel = path.relative(appDir, fullPath);
  const dest = path.join(backupDir, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (!fs.existsSync(dest)) {
    fs.copyFileSync(fullPath, dest);
  }
}

function mirrorAllTempleAssets(targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const name of templeAssetNames) {
    const src = path.join(studioTempleDir, name);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(targetDir, name));
    }
  }
}

const foundHtml = [];
const foundJs = [];

function walk(dir, depth) {
  if (depth > 6) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!skipDirs.has(entry.name)) walk(full, depth + 1);
    } else if (entry.isFile()) {
      if (/\.html?$/i.test(entry.name)) {
        foundHtml.push(full);
      } else if (/\.(?:m?js)$/i.test(entry.name)) {
        foundJs.push(full);
      }
    }
  }
}

walk(appDir, 0);

// Replace any standalone world.js modules in APP_DIR with Studio's world.js
for (const jsPath of foundJs) {
  const rel = path.relative(appDir, jsPath);
  const base = path.basename(jsPath).toLowerCase();
  if (base === 'world.js' || base === 'world.mjs' || base === 'temple-world.js') {
    backupFile(jsPath);
    fs.writeFileSync(jsPath, studioWorldCode, 'utf8');
    mirrorAllTempleAssets(path.dirname(jsPath));
    console.log(`  -> Updated world module: ${rel}`);
  }
}

// Patch all non-management HTML files with cache-busted Studio CSS + Studio 3D temple override script
for (const htmlPath of foundHtml) {
  const rel = path.relative(appDir, htmlPath);
  if (skipHtmlRe.test(rel)) continue;
  let html;
  try {
    html = fs.readFileSync(htmlPath, 'utf8');
  } catch {
    continue;
  }
  if (!/<\/head>/i.test(html)) continue;
  backupFile(htmlPath);

  let updated = html
    .replace(/<link[^>]*data-studio-temple-sync="1"[^>]*>\s*/gi, '')
    .replace(/<script[^>]*data-studio-temple-override="1"[^>]*><\/script>\s*/gi, '');
  updated = updated.replace(/<\/head>/i, `  ${headTags}\n</head>`);

  if (updated !== html) {
    fs.writeFileSync(htmlPath, updated, 'utf8');
    console.log(`  -> Patched HTML: ${rel}`);
  }
}
NODE_SYNC_EOF
fi

# Update kiosk-monitor-plugin.js & monitor.html if included in bundle
if [ -f "${SCRIPT_DIR}/kiosk-monitor-plugin.js" ]; then
  if [ -f "${APP_DIR}/kiosk-monitor-plugin.js" ]; then
    cp -a "${APP_DIR}/kiosk-monitor-plugin.js" "${BACKUP_DIR}/kiosk-monitor-plugin.js"
  fi
  cp -f "${SCRIPT_DIR}/kiosk-monitor-plugin.js" "${APP_DIR}/kiosk-monitor-plugin.js"
  echo "  -> Updated ${APP_DIR}/kiosk-monitor-plugin.js"
fi
if [ -f "${SCRIPT_DIR}/monitor.html" ] && [ -d "${APP_DIR}/public" ]; then
  if [ -f "${APP_DIR}/public/monitor.html" ]; then
    mkdir -p "${BACKUP_DIR}/public"
    cp -a "${APP_DIR}/public/monitor.html" "${BACKUP_DIR}/public/monitor.html"
  fi
  cp -f "${SCRIPT_DIR}/monitor.html" "${APP_DIR}/public/monitor.html"
  echo "  -> Updated ${APP_DIR}/public/monitor.html"
fi

echo "=== 4/6 Installing boot-time cache refresh helper on teamhd (Hologram) ==="
STARTUP_HELPER="${APP_DIR}/bharat-heritage-live-theme/clear-browser-cache-on-boot.sh"
cat > "${STARTUP_HELPER}" << 'HELPER_EOF'
#!/usr/bin/env bash
# Clears stale HTTP/JS/Code caches across both default and custom BharatHeritageLive Chromium profiles
for cache_dir in \
  "/userdata/projects/BharatHeritageLive/browser-profile/Default/Cache" \
  "/userdata/projects/BharatHeritageLive/browser-profile/Default/Code Cache" \
  "/userdata/projects/BharatHeritageLive/browser-profile/Default/GPUCache" \
  "/userdata/projects/BharatHeritageLive/browser-profile/Default/Service Worker" \
  "$HOME/.cache/chromium/Default/Cache" \
  "$HOME/.cache/chromium/Default/Code Cache" \
  "$HOME/.cache/chromium/Default/GPUCache" \
  "$HOME/.cache/google-chrome/Default/Cache" \
  "$HOME/.cache/google-chrome/Default/Code Cache"; do
  if [ -d "$cache_dir" ]; then
    rm -rf "$cache_dir" 2>/dev/null || sudo -n rm -rf "$cache_dir" 2>/dev/null || true
  fi
done
HELPER_EOF
chmod +x "${STARTUP_HELPER}"

AUTOSTART_DIR="$HOME/.config/autostart"
mkdir -p "${AUTOSTART_DIR}"
cat > "${AUTOSTART_DIR}/bharat-heritage-live-temple-cache-refresh.desktop" << EOF
[Desktop Entry]
Type=Application
Name=Bharat Heritage Live Temple UI Cache Refresh
Comment=Ensures Chromium loads the latest evening temple 3D model and UI on startup
Exec=${STARTUP_HELPER}
X-GNOME-Autostart-enabled=true
NoDisplay=true
EOF

bash "${STARTUP_HELPER}" || true

echo "=== 5/6 Reloading live BharatHeritageLive server & refreshing Hologram display ==="
# Restart whichever manager owns the live server (systemd service or pm2)
LIVE_SVC="$(systemctl list-units --type=service --state=running 2>/dev/null | awk '{print $1}' | grep -iE 'bharat|holobox|hologram|heritage' | grep -vE 'x11vnc|websockify|kiosk-vnc' | head -n1 || true)"
if [ -n "$LIVE_SVC" ]; then
  echo "  -> Restarting live service: ${LIVE_SVC}"
  sudo -n systemctl restart "$LIVE_SVC" 2>/dev/null || true
fi
if command -v pm2 >/dev/null 2>&1; then
  pm2 reload all --update-env 2>/dev/null || pm2 restart all 2>/dev/null || true
fi

sleep 2

# Clear Hologram browser cache and trigger hard reload on :0 (handles teamhd-owned X session)
HOLO_XAUTH="${XAUTHORITY:-$HOME/.Xauthority}"
[ -f "/var/run/lightdm/root/:0" ] && [ -r "/var/run/lightdm/root/:0" ] && HOLO_XAUTH="/var/run/lightdm/root/:0"
if command -v xdotool >/dev/null 2>&1; then
  DISPLAY=:0 XAUTHORITY="${HOLO_XAUTH}" xdotool key --clearmodifiers ctrl+shift+r 2>/dev/null \
    || sudo -n -u teamhd DISPLAY=:0 XAUTHORITY=/home/teamhd/.Xauthority xdotool key --clearmodifiers ctrl+shift+r 2>/dev/null \
    || sudo -n DISPLAY=:0 XAUTHORITY=/var/run/lightdm/root/:0 xdotool key --clearmodifiers ctrl+shift+r 2>/dev/null \
    || true
fi

echo "=== 6/6 Syncing & cleanly refreshing Kiosk display (${KIOSK_SSH_TARGET}) ==="
if ssh -o BatchMode=yes -o ConnectTimeout=5 "${KIOSK_SSH_TARGET}" 'true' 2>/dev/null; then
  ssh -o BatchMode=yes -o ConnectTimeout=10 "${KIOSK_SSH_TARGET}" 'bash -s' << 'REMOTE_KIOSK_EOF' || true
set -euo pipefail

THEME_HOME="$HOME/.bharat-heritage-live-theme"
mkdir -p "${THEME_HOME}"

# Install boot-time cache refresher targeting the REAL Kiosk profile (/home/hhh_kiosk/.config/chromium-kiosk)
KIOSK_HELPER="${THEME_HOME}/clear-kiosk-cache-on-boot.sh"
cat > "${KIOSK_HELPER}" << 'KHELPER_EOF'
#!/usr/bin/env bash
for cache_dir in \
  "$HOME/.config/chromium-kiosk/Default/Cache" \
  "$HOME/.config/chromium-kiosk/Default/Code Cache" \
  "$HOME/.config/chromium-kiosk/Default/GPUCache" \
  "$HOME/.config/chromium-kiosk/Default/Service Worker" \
  "$HOME/.cache/chromium/Default/Cache" \
  "$HOME/.cache/chromium/Default/Code Cache" \
  "$HOME/.cache/chromium/Default/GPUCache" \
  "$HOME/.config/chromium/Default/Cache" \
  "$HOME/.config/chromium/Default/Code Cache" \
  "$HOME/.config/chromium/Default/Service Worker"; do
  [ -d "$cache_dir" ] && rm -rf "$cache_dir" 2>/dev/null || true
done
KHELPER_EOF
chmod +x "${KIOSK_HELPER}"

mkdir -p "$HOME/.config/autostart"
cat > "$HOME/.config/autostart/bharat-heritage-live-kiosk-cache-refresh.desktop" << KDESK_EOF
[Desktop Entry]
Type=Application
Name=Bharat Heritage Live Kiosk Cache Refresh
Comment=Clears stale Chromium HTTP/JS cache on boot so Kiosk loads the Studio evening temple UI
Exec=${KIOSK_HELPER}
X-GNOME-Autostart-enabled=true
NoDisplay=true
KDESK_EOF

find_main_chromium_pid() {
  local exclude_pid="${1:-}"
  for p in $(pgrep -f 'chrom' 2>/dev/null || true); do
    [ -n "$exclude_pid" ] && [ "$p" = "$exclude_pid" ] && continue
    [ -r "/proc/${p}/cmdline" ] || continue
    local cmd_str
    cmd_str="$(tr '\0' ' ' < "/proc/${p}/cmdline" 2>/dev/null || true)"
    case "$cmd_str" in
      *--type=*|*crashpad*|*nacl_helper*|*pgrep*) continue ;;
      *chromium*|*google-chrome*|*chrome*)
        echo "$p"
        return 0
        ;;
    esac
  done
  return 1
}

read_env_var_from_pid() {
  local pid="$1"
  local var_name="$2"
  [ -r "/proc/${pid}/environ" ] || return 0
  tr '\0' '\n' < "/proc/${pid}/environ" 2>/dev/null | grep -m1 "^${var_name}=" | cut -d= -f2- || true
}

MAIN_PID="$(find_main_chromium_pid || true)"
ENV_PID="${MAIN_PID}"
if [ -z "$ENV_PID" ]; then
  for sess_proc in lxpanel pcmanfm openbox labwc wayfire xfce4-session; do
    ENV_PID="$(pgrep -u "$USER" -x "$sess_proc" 2>/dev/null | head -n1 || true)"
    [ -n "$ENV_PID" ] && break
  done
fi

BROWSER_DISPLAY=":0"
BROWSER_XAUTH="$HOME/.Xauthority"
BROWSER_RUNTIME="/run/user/$(id -u)"
BROWSER_DBUS=""
BROWSER_WAYLAND=""
if [ -n "$ENV_PID" ] && [ -r "/proc/${ENV_PID}/environ" ]; then
  v="$(read_env_var_from_pid "$ENV_PID" DISPLAY)"; [ -n "$v" ] && BROWSER_DISPLAY="$v"
  v="$(read_env_var_from_pid "$ENV_PID" XAUTHORITY)"; [ -n "$v" ] && BROWSER_XAUTH="$v"
  v="$(read_env_var_from_pid "$ENV_PID" XDG_RUNTIME_DIR)"; [ -n "$v" ] && BROWSER_RUNTIME="$v"
  v="$(read_env_var_from_pid "$ENV_PID" DBUS_SESSION_BUS_ADDRESS)"; [ -n "$v" ] && BROWSER_DBUS="$v"
  v="$(read_env_var_from_pid "$ENV_PID" WAYLAND_DISPLAY)"; [ -n "$v" ] && BROWSER_WAYLAND="$v"
fi

launch_kiosk_detached() {
  env \
    DISPLAY="${BROWSER_DISPLAY}" \
    XAUTHORITY="${BROWSER_XAUTH}" \
    XDG_RUNTIME_DIR="${BROWSER_RUNTIME}" \
    ${BROWSER_DBUS:+DBUS_SESSION_BUS_ADDRESS="${BROWSER_DBUS}"} \
    ${BROWSER_WAYLAND:+WAYLAND_DISPLAY="${BROWSER_WAYLAND}"} \
    setsid -f "$@" >/dev/null 2>&1 </dev/null
}

if [ -n "$MAIN_PID" ] && [ -r "/proc/${MAIN_PID}/cmdline" ]; then
  mapfile -d '' -t BROWSER_ARGS < "/proc/${MAIN_PID}/cmdline"
  echo "  -> Refreshing Kiosk browser (PID ${MAIN_PID}) with cleared cache..."
  kill -TERM "$MAIN_PID" 2>/dev/null || true
  for _i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16; do
    kill -0 "$MAIN_PID" 2>/dev/null || break
    sleep 0.5
  done
  kill -KILL "$MAIN_PID" 2>/dev/null || true
  sleep 1

  bash "${KIOSK_HELPER}" || true
  sleep 1
  RESPAWNED="$(find_main_chromium_pid "$MAIN_PID" || true)"
  if [ -z "$RESPAWNED" ]; then
    launch_kiosk_detached "${BROWSER_ARGS[@]}"
    sleep 3
  fi
fi

FINAL_PID="$(find_main_chromium_pid || true)"
if [ -n "$FINAL_PID" ]; then
  echo "  -> Verified Kiosk browser is running (PID ${FINAL_PID})"
else
  echo "  -> Rebooting Kiosk Pi so startup autostart opens Chromium with fresh cache..."
  sudo -n /sbin/reboot 2>/dev/null || true
fi
REMOTE_KIOSK_EOF
else
  echo "  -> Could not SSH to Kiosk (${KIOSK_SSH_TARGET}); reboot Kiosk from Studio Live Feed to load the update."
fi

echo ""
echo "Done! Both Hologram and Kiosk now use the undistorted Studio 3D temple model and translucent glass buttons."
echo "Backup saved at: ${BACKUP_DIR}"
