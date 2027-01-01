#!/usr/bin/env bash
set -euo pipefail

# Non-disruptive Dual Live Feed installer (run on teamhd / 100.72.240.33)
# Captures:
#   1) Hologram physical display :0 on teamhd      -> 127.0.0.1:5900 -> 127.0.0.1:6080
#   2) Kiosk physical display :0 on 10.10.42.49    -> SSH tunnel 127.0.0.1:5901 -> 127.0.0.1:6081
#
# Does NOT restart XFCE, LightDM, Chromium, or PM2.
# Uses SSH key authentication (never hardcodes passwords).

KIOSK_SSH_TARGET="hhh_kiosk@10.10.42.49"
APP_DIR="/home/heritage_hologram/BharatHeritageLive/software"

echo "=== 1/6 Installing x11vnc, novnc, websockify on teamhd (Hologram) ==="
sudo apt-get update
sudo apt-get install -y x11vnc novnc websockify openssh-client ffmpeg

echo "=== 2/6 Installing Hologram display :0 services on teamhd (127.0.0.1:5900 & 6080) ==="
sudo tee /etc/systemd/system/x11vnc-hologram.service > /dev/null << 'EOF'
[Unit]
Description=Heritage Hologram Physical Display :0 VNC Capture (Localhost Only)
After=lightdm.service display-manager.service graphical.target
Wants=display-manager.service

[Service]
Type=simple
User=root
Restart=always
RestartSec=3
Nice=10
CPUQuota=35%
ExecStartPre=/bin/sh -c 'for i in $(seq 1 30); do [ -f /var/run/lightdm/root/:0 ] && exit 0; sleep 1; done; exit 1'
ExecStart=/usr/bin/x11vnc -display :0 -auth /var/run/lightdm/root/:0 -forever -shared -localhost -rfbport 5900 -scale 1/2 -noxdamage -defer 40 -wait 40 -ncache 0 -nopw -o /var/log/x11vnc-hologram.log
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=graphical.target
EOF

sudo tee /etc/systemd/system/websockify-hologram.service > /dev/null << 'EOF'
[Unit]
Description=Heritage Hologram noVNC Websockify Bridge (Localhost Only)
After=x11vnc-hologram.service network.target
Requires=x11vnc-hologram.service

[Service]
Type=simple
User=heritage_hologram
Restart=always
RestartSec=3
ExecStart=/usr/bin/websockify --web=/usr/share/novnc 127.0.0.1:6080 127.0.0.1:5900
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

echo "=== 3/6 Setting up key-based SSH from teamhd -> ${KIOSK_SSH_TARGET} ==="
if [ ! -f "$HOME/.ssh/id_ed25519" ]; then
  ssh-keygen -t ed25519 -N "" -f "$HOME/.ssh/id_ed25519"
fi
echo "You will be prompted once for the ${KIOSK_SSH_TARGET} SSH password to copy the key:"
ssh-copy-id -i "$HOME/.ssh/id_ed25519.pub" "${KIOSK_SSH_TARGET}"

echo "=== 4/6 Installing x11vnc service on Kiosk (${KIOSK_SSH_TARGET}) (127.0.0.1:5900) ==="
echo "You may be prompted for sudo password on the Kiosk machine:"
ssh -t "${KIOSK_SSH_TARGET}" 'bash -s' << 'REMOTE_EOF'
set -euo pipefail
sudo apt-get update
sudo apt-get install -y x11vnc ffmpeg libxtst6

sudo tee /etc/systemd/system/x11vnc-kiosk-screen.service > /dev/null << 'UNIT'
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

sudo systemctl daemon-reload
sudo systemctl enable --now x11vnc-kiosk-screen.service
ss -tlnp | grep 5900 || true
REMOTE_EOF

echo "=== 5/6 Installing persistent SSH tunnel & Kiosk websockify bridge on teamhd ==="
sudo tee /etc/systemd/system/kiosk-vnc-tunnel.service > /dev/null << EOF
[Unit]
Description=Persistent Localhost SSH Tunnel from teamhd:5901 to Kiosk (10.10.42.49:5900)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=heritage_hologram
Restart=always
RestartSec=5
ExecStart=/usr/bin/ssh -NT -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o BatchMode=yes -o Compression=no -o IPQoS=lowdelay -L 127.0.0.1:5901:127.0.0.1:5900 ${KIOSK_SSH_TARGET}
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

sudo tee /etc/systemd/system/websockify-kiosk.service > /dev/null << 'EOF'
[Unit]
Description=Heritage Kiosk noVNC Websockify Bridge (Localhost Only -> Tunnel 5901)
After=kiosk-vnc-tunnel.service network.target
Requires=kiosk-vnc-tunnel.service

[Service]
Type=simple
User=heritage_hologram
Restart=always
RestartSec=3
ExecStart=/usr/bin/websockify --web=/usr/share/novnc 127.0.0.1:6081 127.0.0.1:5901
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

echo "=== 6/6 Enabling services & verifying localhost-only listeners ==="
sudo systemctl daemon-reload
sudo systemctl enable --now \
  x11vnc-hologram.service \
  websockify-hologram.service \
  kiosk-vnc-tunnel.service \
  websockify-kiosk.service

sleep 2
ss -tlnp | grep -E '5900|5901|6080|6081' || true

echo ""
echo "Done! Next: attach kiosk-monitor-plugin.js in ${APP_DIR}/server.js,"
echo "set ALLOWED_MONITOR_ORIGINS and KIOSK_MONITOR_TOKEN, and run: pm2 reload all --update-env"
