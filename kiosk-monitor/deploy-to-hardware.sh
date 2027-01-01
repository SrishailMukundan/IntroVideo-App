#!/usr/bin/env bash
set -euo pipefail

# =============================================================================
# One-Command Deploy to Hologram & Kiosk Hardware
# =============================================================================
# Deploys the updated kiosk-monitor-plugin.js (with native /management/avatars
# bridge) and Studio 3D evening temple UI to:
#   - Hologram server: heritage_hologram@100.72.240.33
#   - Kiosk display:   hhh_kiosk@10.10.42.49
#
# Preserves the existing built-in /management/avatars interface untouched.
#
# Usage:
#   bash kiosk-monitor/deploy-to-hardware.sh
#   # Or from an extracted bundle folder:
#   bash deploy-to-hardware.sh
# =============================================================================

HOLOGRAM_SSH="${HOLOGRAM_SSH:-heritage_hologram@100.72.240.33}"
KIOSK_SSH="${KIOSK_SSH:-hhh_kiosk@10.10.42.49}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

STAGE_ROOT="$(mktemp -d)"
trap 'rm -rf "${STAGE_ROOT}"' EXIT
BUNDLE_DIR="${STAGE_ROOT}/bharat-heritage-live-temple-ui"
mkdir -p "${BUNDLE_DIR}/temple"

# Support running either from repo (kiosk-monitor/) or from an extracted bundle directory
if [ -d "${SCRIPT_DIR}/bharat-heritage-live-theme" ]; then
  THEME_SRC="${SCRIPT_DIR}/bharat-heritage-live-theme"
  PLUGIN_SRC="${SCRIPT_DIR}"
  REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
  TEMPLE_SRC="${REPO_ROOT}/public/assets/temple"
else
  THEME_SRC="${SCRIPT_DIR}"
  PLUGIN_SRC="${SCRIPT_DIR}"
  TEMPLE_SRC="${SCRIPT_DIR}/temple"
fi

echo "=== 1/3 Staging Hologram Plugin & Evening Temple bundle ==="
for f in temple-ui-sync.css studio-temple-override.js install-temple-ui.sh; do
  if [ ! -f "${THEME_SRC}/${f}" ]; then
    echo "ERROR: Missing required file: ${THEME_SRC}/${f}"
    exit 1
  fi
  cp -f "${THEME_SRC}/${f}" "${BUNDLE_DIR}/${f}"
done
chmod +x "${BUNDLE_DIR}/install-temple-ui.sh"

for f in kiosk-monitor-plugin.js monitor.html; do
  if [ -f "${PLUGIN_SRC}/${f}" ]; then
    cp -f "${PLUGIN_SRC}/${f}" "${BUNDLE_DIR}/${f}"
  fi
done

for asset in world.js corridor.jpg gateway.webp gopuram.webp lamp.webp niche.jpg sanctum.webp; do
  if [ -f "${TEMPLE_SRC}/${asset}" ]; then
    cp -f "${TEMPLE_SRC}/${asset}" "${BUNDLE_DIR}/temple/${asset}"
  fi
done

TARBALL="${STAGE_ROOT}/bharat-heritage-live-temple-ui.tar.gz"
tar -czf "${TARBALL}" -C "${STAGE_ROOT}" bharat-heritage-live-temple-ui

echo "=== 2/3 Uploading bundle to Hologram (${HOLOGRAM_SSH}) ==="
scp -o ConnectTimeout=10 "${TARBALL}" "${HOLOGRAM_SSH}:~/bharat-heritage-live-temple-ui.tar.gz"

echo "=== 3/3 Installing on Hologram (${HOLOGRAM_SSH}) and refreshing Kiosk (${KIOSK_SSH}) ==="
ssh -o ConnectTimeout=10 "${HOLOGRAM_SSH}" "bash -s" -- "${KIOSK_SSH}" << 'REMOTE_DEPLOY_EOF'
set -euo pipefail
KIOSK_TARGET="${1:-hhh_kiosk@10.10.42.49}"
cd "$HOME"
rm -rf "$HOME/bharat-heritage-live-temple-ui"
tar -xzf "$HOME/bharat-heritage-live-temple-ui.tar.gz"
cd "$HOME/bharat-heritage-live-temple-ui"
KIOSK_SSH_TARGET="${KIOSK_TARGET}" bash install-temple-ui.sh
REMOTE_DEPLOY_EOF

echo ""
echo "Deployment complete!"
echo "  Management Avatars: https://hhhhologram.tailc77a60.ts.net:8444/management/avatars"
echo "  Hologram Server:    ${HOLOGRAM_SSH}"
echo "  Kiosk Touchscreen:  ${KIOSK_SSH}"
