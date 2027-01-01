# Bharat Heritage Live — Native Avatar Bridge, Startup UI & Live Monitoring

Target hardware:
- **Hologram server**: `heritage_hologram@100.72.240.33` (`https://hhhhologram.tailc77a60.ts.net:8444/management/avatars`)
- **Kiosk touchscreen**: `hhh_kiosk@10.10.42.49`

This folder contains:
1. **Native `/management/avatars` Bridge (`kiosk-monitor-plugin.js`)** — leaves your existing built-in Management Interface at `https://hhhhologram.tailc77a60.ts.net:8444/management/avatars` completely untouched, while adding an authenticated CORS bridge (`/management/monitor/avatars`) so Studio's **Add to Kiosk** button creates avatars directly inside your existing management interface (name, description, system prompt, static image, introductory video, listening video, speaking video).
2. **Studio Evening Temple UI & 3D Model Startup Kit (`bharat-heritage-live-theme/`)** — syncs the evening night-sky UI, undistorted 3D temple model (`world.js`), and translucent glass buttons onto both `heritage_hologram@100.72.240.33` and `hhh_kiosk@10.10.42.49`.
3. **Non-disruptive Dual Live Feed (`install-kiosk-monitor.sh` + `kiosk-monitor-plugin.js` + `monitor.html`)** — streams physical X11 display `:0` over Tailscale via `x11vnc` + `websockify` + `noVNC`.

---

## Part A: One-Command Deploy to Hologram & Kiosk

From any workstation on Tailscale/LAN with SSH access to `heritage_hologram@100.72.240.33`:

```bash
bash kiosk-monitor/deploy-to-hardware.sh
```

Or download the ready-to-install bundle directly from the Studio **Live Feed → Startup UI** panel, then run on `heritage_hologram@100.72.240.33`:

```bash
tar -xzf bharat-heritage-live-temple-ui.tar.gz
cd bharat-heritage-live-temple-ui
bash install-temple-ui.sh
```

What this does automatically (safely backing up originals first):
- Leaves your built-in Management Interface at `https://hhhhologram.tailc77a60.ts.net:8444/management/avatars` completely untouched.
- Updates `kiosk-monitor-plugin.js` with the authenticated `/management/monitor/avatars` bridge that auto-discovers your existing avatar creation API and submits new avatars directly into `/management/avatars`.
- Installs the updated `world.js` and temple textures into `BharatHeritageLive/software` and refreshes the Chromium cache on both `heritage_hologram@100.72.240.33` and `hhh_kiosk@10.10.42.49`.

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
