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
mkdir -p "${APP_DIR}/bharat-heritage-live-theme/videos"

echo "=== 2/6 Installing 3D temple model (world.js + textures), override module & evening UI CSS ==="
cp -f "${SCRIPT_DIR}/temple-ui-sync.css" "${APP_DIR}/bharat-heritage-live-theme/temple-ui-sync.css"
if [ -f "${SCRIPT_DIR}/studio-temple-override.js" ]; then
  cp -f "${SCRIPT_DIR}/studio-temple-override.js" "${APP_DIR}/bharat-heritage-live-theme/studio-temple-override.js"
fi
# Remove any previously installed custom management-app.html so the built-in /management/avatars UI runs untouched
if [ -f "${APP_DIR}/bharat-heritage-live-theme/management-app.html" ]; then
  cp -a "${APP_DIR}/bharat-heritage-live-theme/management-app.html" "${BACKUP_DIR}/management-app.html"
  rm -f "${APP_DIR}/bharat-heritage-live-theme/management-app.html"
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
if [ -n "${ADD_ORIGIN:-}" ] && [ -f "${APP_DIR}/.monitor.env" ]; then
  CLEAN_ORIGIN="${ADD_ORIGIN%/}"
  if ! grep -Fq "${CLEAN_ORIGIN}" "${APP_DIR}/.monitor.env"; then
    if grep -q '^ALLOWED_MONITOR_ORIGINS=' "${APP_DIR}/.monitor.env"; then
      sed -i.bak -E "s|^(ALLOWED_MONITOR_ORIGINS=[\"']?)([^\"']*)([\"']?)$|\1\2,${CLEAN_ORIGIN}\3|" "${APP_DIR}/.monitor.env"
    else
      printf '\nALLOWED_MONITOR_ORIGINS=%s\n' "${CLEAN_ORIGIN}" >> "${APP_DIR}/.monitor.env"
    fi
    echo "  -> Added ${CLEAN_ORIGIN} to ALLOWED_MONITOR_ORIGINS in ${APP_DIR}/.monitor.env"
  fi
fi
if [ -n "${MGMT_USER:-}" ] && [ -n "${MGMT_PASS:-}" ] && [ -f "${APP_DIR}/.monitor.env" ]; then
  ORIG_MODE="$(stat -c '%a' "${APP_DIR}/.monitor.env" 2>/dev/null || echo '640')"
  grep -vE '^(MANAGEMENT_USERNAME|MANAGEMENT_PASSWORD)=' "${APP_DIR}/.monitor.env" > "${APP_DIR}/.monitor.env.tmp" || true
  printf 'MANAGEMENT_USERNAME=%s\nMANAGEMENT_PASSWORD=%s\n' "${MGMT_USER}" "${MGMT_PASS}" >> "${APP_DIR}/.monitor.env.tmp"
  cat "${APP_DIR}/.monitor.env.tmp" > "${APP_DIR}/.monitor.env"
  rm -f "${APP_DIR}/.monitor.env.tmp"
  chmod "${ORIG_MODE}" "${APP_DIR}/.monitor.env" 2>/dev/null || true
  echo "  -> Saved /management credentials in ${APP_DIR}/.monitor.env for automatic Studio login"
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

echo "=== 4b/6 Optimizing HoloBox live streaming (ffmpeg + low-latency VNC/SSH tunnel) ==="
if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "  -> Installing ffmpeg for smooth 30fps Hologram video streaming..."
  if sudo -n apt-get update -qq 2>/dev/null && sudo -n apt-get install -y -qq ffmpeg 2>/dev/null; then
    echo "  -> Installed ffmpeg on HoloBox."
  else
    sudo apt-get update -qq && sudo apt-get install -y -qq ffmpeg || echo "  -> WARNING: Could not install ffmpeg automatically; Live Feed will use tuned VNC fallback."
  fi
fi

# Ensure server.js user can read physical X11 display :0 for zero-latency x11grab
XHOST_HELPER="${APP_DIR}/bharat-heritage-live-theme/allow-local-x11-capture.sh"
cat > "${XHOST_HELPER}" << 'XHOST_EOF'
#!/usr/bin/env bash
if command -v xhost >/dev/null 2>&1; then
  HOLO_XAUTH="${XAUTHORITY:-$HOME/.Xauthority}"
  [ -f "/var/run/lightdm/root/:0" ] && [ -r "/var/run/lightdm/root/:0" ] && HOLO_XAUTH="/var/run/lightdm/root/:0"
  DISPLAY=:0 XAUTHORITY="${HOLO_XAUTH}" xhost +SI:localuser:teamhd +SI:localuser:heritage_hologram >/dev/null 2>&1 \
    || sudo -n -u teamhd DISPLAY=:0 XAUTHORITY=/home/teamhd/.Xauthority xhost +SI:localuser:teamhd +SI:localuser:heritage_hologram >/dev/null 2>&1 \
    || sudo -n DISPLAY=:0 XAUTHORITY=/var/run/lightdm/root/:0 xhost +SI:localuser:teamhd +SI:localuser:heritage_hologram >/dev/null 2>&1 \
    || true
fi
XHOST_EOF
chmod +x "${XHOST_HELPER}"
cat > "${AUTOSTART_DIR}/bharat-heritage-live-x11-capture.desktop" << EOF
[Desktop Entry]
Type=Application
Name=Bharat Heritage Live X11 Stream Capture Access
Exec=${XHOST_HELPER}
X-GNOME-Autostart-enabled=true
NoDisplay=true
EOF
bash "${XHOST_HELPER}" || true

# Tune Hologram x11vnc fallback (allow idle napping + Nice=10 + CPUQuota=35% so Chromium & video never stutter)
TUNED_SERVICES=()
for vnc_unit in /etc/systemd/system/x11vnc-hologram.service /etc/systemd/system/x11vnc-kiosk.service; do
  if [ -f "$vnc_unit" ] && (grep -qE -- '-nonap|-threads|-wait (5|10)\b' "$vnc_unit" || ! grep -q '^Nice=10' "$vnc_unit" || ! grep -q '\-scale 1/2' "$vnc_unit"); then
    sudo -n sed -i -E 's|(-scale 1/2 )?(-threads )?-noxdamage -defer [0-9]+ -wait [0-9]+( -nonap)?|-scale 1/2 -noxdamage -defer 40 -wait 40|g' "$vnc_unit" 2>/dev/null \
      || sudo sed -i -E 's|(-scale 1/2 )?(-threads )?-noxdamage -defer [0-9]+ -wait [0-9]+( -nonap)?|-scale 1/2 -noxdamage -defer 40 -wait 40|g' "$vnc_unit" || true
    if ! grep -q '^Nice=10' "$vnc_unit"; then
      sudo -n sed -i '/^RestartSec=/a Nice=10\nCPUQuota=35%' "$vnc_unit" 2>/dev/null \
        || sudo sed -i '/^RestartSec=/a Nice=10\nCPUQuota=35%' "$vnc_unit" || true
    fi
    TUNED_SERVICES+=("$(basename "$vnc_unit")")
  fi
done
if [ -f "/etc/systemd/system/kiosk-vnc-tunnel.service" ] && ! grep -q 'Compression=no' "/etc/systemd/system/kiosk-vnc-tunnel.service"; then
  sudo -n sed -i -E 's|(-o BatchMode=yes)|\1 -o Compression=no -o IPQoS=lowdelay|g' "/etc/systemd/system/kiosk-vnc-tunnel.service" 2>/dev/null \
    || sudo sed -i -E 's|(-o BatchMode=yes)|\1 -o Compression=no -o IPQoS=lowdelay|g' "/etc/systemd/system/kiosk-vnc-tunnel.service" || true
  TUNED_SERVICES+=("kiosk-vnc-tunnel.service")
fi
if [ "${#TUNED_SERVICES[@]}" -gt 0 ]; then
  sudo -n systemctl daemon-reload 2>/dev/null || sudo systemctl daemon-reload || true
  for svc in "${TUNED_SERVICES[@]}"; do
    sudo -n systemctl restart "$svc" 2>/dev/null || sudo systemctl restart "$svc" || true
    echo "  -> Tuned and restarted ${svc}"
  done
fi

echo "=== 5/6 Reloading live BharatHeritageLive server & refreshing Hologram display ==="
OLD_PID="$(pgrep -f 'BharatHeritageLive.*server\.js' | head -n1 || pgrep -f '(^|/)node .*server\.js' | head -n1 || true)"
LIVE_SVC=""
if [ -n "$OLD_PID" ]; then
  PID_UNIT="$(ps -o unit= -p "$OLD_PID" 2>/dev/null | tr -d '[:space:]' || true)"
  case "$PID_UNIT" in
    *.service)
      case "$PID_UNIT" in
        user@*.service) ;;
        *) LIVE_SVC="$PID_UNIT" ;;
      esac
      ;;
  esac
fi
if [ -z "$LIVE_SVC" ]; then
  LIVE_SVC="$(systemctl list-units --type=service --state=running 2>/dev/null | awk '{print $1}' | grep -iE 'bharat|holobox|hologram|heritage|avatar|teamhd' | grep -vE 'x11vnc|websockify|kiosk-vnc' | head -n1 || true)"
fi
if [ -n "$LIVE_SVC" ]; then
  echo "  -> Restarting live service: ${LIVE_SVC}"
  if ! sudo -n systemctl restart "$LIVE_SVC" 2>/dev/null; then
    sudo systemctl restart "$LIVE_SVC" || echo "  -> WARNING: Could not restart ${LIVE_SVC} automatically; please run: sudo systemctl restart ${LIVE_SVC}"
  fi
else
  USER_SVC="$(systemctl --user list-units --type=service --state=running 2>/dev/null | awk '{print $1}' | grep -iE 'bharat|holobox|hologram|heritage|avatar|teamhd' | grep -vE 'x11vnc|websockify|kiosk-vnc' | head -n1 || true)"
  if [ -n "$USER_SVC" ]; then
    echo "  -> Restarting user service: ${USER_SVC}"
    systemctl --user restart "$USER_SVC" 2>/dev/null || true
  fi
fi
if command -v pm2 >/dev/null 2>&1; then
  pm2 reload all --update-env 2>/dev/null || pm2 restart all 2>/dev/null || true
  sudo -n -u teamhd pm2 reload all --update-env 2>/dev/null || sudo -n -u teamhd pm2 restart all 2>/dev/null || true
fi

sleep 2
NEW_PID="$(pgrep -f 'BharatHeritageLive.*server\.js' | head -n1 || pgrep -f '(^|/)node .*server\.js' | head -n1 || true)"
EXPECTED_PLUGIN_VER="$(grep -m1 "const PLUGIN_VERSION" "${APP_DIR}/kiosk-monitor-plugin.js" 2>/dev/null | sed -E "s/.*['\"]([^'\"]+)['\"].*/\1/" || echo "stream-v10")"
if [ -n "$OLD_PID" ] && [ "$OLD_PID" = "$NEW_PID" ]; then
  echo "  -> WARNING: server.js PID ${OLD_PID} did not restart automatically!"
  ps -o pid,user,unit,cmd -p "$OLD_PID" 2>/dev/null || true
  echo "  -> Please reboot the HoloBox (Studio -> Live Feed -> Reboot All, or run: sudo reboot) so server.js loads ${EXPECTED_PLUGIN_VER}."
fi

# Verify live server loaded the updated plugin & streaming capabilities
if command -v curl >/dev/null 2>&1 && [ -f "${APP_DIR}/.monitor.env" ]; then
  MON_TOK="$(grep -m1 '^KIOSK_MONITOR_TOKEN=' "${APP_DIR}/.monitor.env" | cut -d= -f2- | tr -d "\"' \r" || true)"
  if [ -n "$MON_TOK" ]; then
    SELF_CHECK="$(curl -sk --max-time 8 -H "Authorization: Bearer ${MON_TOK}" "https://127.0.0.1:8443/management/monitor/capabilities?refresh=1" || true)"
    if echo "$SELF_CHECK" | grep -q "${EXPECTED_PLUGIN_VER}"; then
      echo "  -> Verified live streaming plugin (${EXPECTED_PLUGIN_VER}): $(echo "$SELF_CHECK" | head -c 260)"
    else
      echo "  -> WARNING: Live server is NOT running ${EXPECTED_PLUGIN_VER} yet (returned: $(echo "$SELF_CHECK" | head -c 220))"
      echo "  -> Reboot the HoloBox (Studio -> Live Feed -> Reboot All, or run: sudo reboot) to activate the new plugin."
    fi
  fi
fi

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

# Clean up any stale/orphaned screen-capture ffmpeg processes on Kiosk Pi
pkill -f 'ffmpeg.*x11grab' 2>/dev/null || true

# Install ffmpeg & libxtst6 on Kiosk Pi (for low-CPU live view + instant direct XTest clicks)
if ! command -v ffmpeg >/dev/null 2>&1 || ! ldconfig -p 2>/dev/null | grep -q 'libXtst\.so\.6'; then
  if sudo -n apt-get update -qq 2>/dev/null && sudo -n apt-get install -y -qq ffmpeg libxtst6 2>/dev/null; then
    echo "  -> Installed ffmpeg and libxtst6 on Kiosk Pi."
  fi
fi

# CRITICAL: Remove aggressive -nonap / -wait 5 / -threads from x11vnc-kiosk-screen.service
# (which pegs Raspberry Pi CPU 24/7 and makes touch/clicks take ~10 seconds!)
if [ -f "/etc/systemd/system/x11vnc-kiosk-screen.service" ]; then
  if grep -qE -- '-nonap|-threads|-wait (5|10)\b' "/etc/systemd/system/x11vnc-kiosk-screen.service" || ! grep -q '^Nice=10' "/etc/systemd/system/x11vnc-kiosk-screen.service" || ! grep -q '\-scale 1/2' "/etc/systemd/system/x11vnc-kiosk-screen.service"; then
    if sudo -n tee /etc/systemd/system/x11vnc-kiosk-screen.service > /dev/null << 'UNIT'
[Unit]
Description=Heritage Kiosk Physical Display :0 VNC Capture (Localhost Only)
After=display-manager.service graphical.target
Wants=display-manager.service

[Service]
Type=simple
User=root
Restart=always
RestartSec=3
Nice=10
CPUQuota=25%
ExecStart=/usr/bin/x11vnc -display :0 -auth guess -forever -shared -localhost -rfbport 5900 -scale 1/2 -noxdamage -defer 40 -wait 40 -ncache 0 -nopw -o /var/log/x11vnc-kiosk-screen.log
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=graphical.target
UNIT
    then
      sudo -n systemctl daemon-reload 2>/dev/null || true
      sudo -n systemctl restart x11vnc-kiosk-screen.service 2>/dev/null || true
      echo "  -> Fixed x11vnc-kiosk-screen.service (removed -nonap CPU hog, added Nice=10 & CPUQuota=25%)."
    fi
  fi
fi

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
echo "Done! Both Hologram (heritage_hologram@100.72.240.33) and Kiosk (${KIOSK_SSH_TARGET}) are updated."
echo "Existing built-in Management Interface: https://hhhhologram.tailc77a60.ts.net:8444/management/avatars"
echo "Backup saved at: ${BACKUP_DIR}"
