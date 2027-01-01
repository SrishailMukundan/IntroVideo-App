# Bharat Heritage Live — Kiosk & Hologram Startup UI + Live Monitoring (`teamhd` · RK3588)

This folder contains both:
1. **Studio Evening Temple UI & 3D Model Startup Kit** (`bharat-heritage-live-theme/`) — syncs the exact same evening night-sky UI, updated 3D temple model (`world.js` with flat sandstone coffered ceiling + evening night sky + oil lamps + incense), and translucent dark-lacquer glass buttons from Hindu Heritage Hall Studio onto both the **Hologram** (`teamhd`) and **Kiosk** (`10.10.42.49`) startup screens.
2. **Non-disruptive Dual Live Feed** (`install-kiosk-monitor.sh` + `kiosk-monitor-plugin.js` + `monitor.html`) — streams physical X11 display `:0` over Tailscale via `x11vnc` + `websockify` + `noVNC`.

---

## Part A: Sync the Studio Evening Temple UI & 3D Model on Startup

Download the ready-to-install bundle directly from the Studio **Live Feed → Startup UI** button (or copy `kiosk-monitor/` and `public/assets/temple/` to `teamhd`), then run on `teamhd`:

```bash
tar -xzf bharat-heritage-live-temple-ui.tar.gz
cd bharat-heritage-live-temple-ui
bash install-temple-ui.sh
```

What this does automatically (safely backing up originals first):
- Installs the updated `world.js` (coffered sandstone temple ceiling + evening night sky + oil lamps) and all 6 temple textures (`corridor.jpg`, `gateway.webp`, `gopuram.webp`, `lamp.webp`, `niche.jpg`, `sanctum.webp`) into `BharatHeritageLive/software`.
- Installs `temple-ui-sync.css` and updates `kiosk-monitor-plugin.js` so port `8443` serves the updated 3D temple assets with `Cache-Control: no-cache` and injects the translucent glass-button evening theme into both the **Hologram** and **Kiosk** HTML screens automatically.
- Installs a boot-time browser cache refresher (`~/.config/autostart/bharat-heritage-live-temple-cache-refresh.desktop`) so both displays always start into the exact evening temple UI on every reboot.

*(Alternative: You can also point Chromium kiosk startup directly at `https://hinduheritagehall.com/kiosk` on the Kiosk Pi and `https://hinduheritagehall.com/hologram` on the Hologram display.)*

---

## Part B: Live Screen Monitoring Setup (on `teamhd`)

### 1. Install System Packages (on `teamhd`)

```bash
sudo apt update
sudo apt install -y x11vnc novnc websockify
```

### 2. Install `http-proxy` in the Existing Node.js App

```bash
cd /home/heritage_hologram/BharatHeritageLive/software
npm install http-proxy
```

### 3. Wire Into Existing `server.js` (Port 8443)

Inside `BharatHeritageLive/software/server.js`:

```js
const { attachKioskMonitor } = require('./kiosk-monitor-plugin');

attachKioskMonitor({
  httpsServer,           // your existing https.createServer(tlsOptions, app)
  isAuthorizedRequest,   // your existing /management auth guard
});
```

### 4. Start, Stop & Manage Services

```bash
sudo systemctl enable --now x11vnc-hologram.service websockify-hologram.service kiosk-vnc-tunnel.service websockify-kiosk.service
pm2 reload all --update-env
```
