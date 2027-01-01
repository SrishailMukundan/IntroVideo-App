/**
 * Drop-in Dual Live Monitor WebSocket proxy + Authenticated Remote Reboot + Two-Way Audio Bridge
 * for raw Node.js httpsServer:
 *   /userdata/projects/BharatHeritageLive/BharatHeritageLive/software/server.js (teamhd, port 8443)
 *
 * Zero extra npm dependencies beyond existing `http-proxy`, attaches cleanly to `httpsServer`
 * and reuses `getManagementSession(req)` plus KIOSK_MONITOR_TOKEN + ALLOWED_MONITOR_ORIGINS.
 *
 * Endpoints:
 *   - WS  /management/monitor/hologram       (alias: /management/monitor/websockify) -> 127.0.0.1:6080 (teamhd :0 VNC fallback)
 *   - WS  /management/monitor/kiosk          -> 127.0.0.1:6081 (SSH tunnel -> hhh_kiosk@10.10.42.49 :0 VNC fallback)
 *   - WS  /management/monitor/hologram-video -> Low-latency 30fps H.264 fMP4 stream of teamhd :0
 *   - WS  /management/monitor/kiosk-video    -> Low-latency 20fps H.264 fMP4 stream of Kiosk Pi :0
 *   - WS  /management/monitor/kiosk-input    -> Instant (<20ms) persistent X11/XTest input channel to Kiosk Pi
 *   - WS  /management/monitor/audio-out      -> Live PCM (24kHz s16le mono) from Hologram default speaker monitor
 *   - WS  /management/monitor/audio-in       -> Live PCM (24kHz s16le mono) from browser mic -> Hologram virtual mic sink
 *   - GET /management/monitor/capabilities   -> Reports fast video/input availability & plugin version
 *   - POST /management/monitor/reboot        -> Authenticated remote reboot of Kiosk Pi (10.10.42.49) & teamhd
 */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const httpProxy = require('http-proxy');

const HOLOGRAM_LOCAL_TARGET = 'http://127.0.0.1:6080';
const KIOSK_LOCAL_TARGET = 'http://127.0.0.1:6081';
const KIOSK_SSH_TARGET = 'hhh_kiosk@10.10.42.49';
const DEFAULT_MIC_SINK = 'hhh_remote_mic_sink';
const AUDIO_SAMPLE_RATE = '24000';
const MONITOR_ENV_PATH = path.join(__dirname, '.monitor.env');
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const PLUGIN_VERSION = '2027-01-01-stream-v13';
let catalogMutationVersion = Date.now();

function loadMonitorEnvFile() {
  const result = {};
  try {
    const raw = fs.readFileSync(MONITOR_ENV_PATH, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      result[key] = val;
    }
  } catch {
    // Optional file
  }
  return result;
}

function getMonitorSetting(key) {
  const fileEnv = loadMonitorEnvFile();
  return String(fileEnv[key] || process.env[key] || '').trim();
}

function getPulseAudioEnv() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  let effectiveRuntimeDir = runtimeDir;
  if (!fs.existsSync(effectiveRuntimeDir)) {
    effectiveRuntimeDir = `/tmp/hhh-pulse-${uid}`;
    try {
      fs.mkdirSync(effectiveRuntimeDir, { recursive: true, mode: 0o700 });
    } catch {
      effectiveRuntimeDir = '/tmp';
    }
  }
  const env = {
    ...process.env,
    XDG_RUNTIME_DIR: effectiveRuntimeDir,
  };
  const configuredPulse = getMonitorSetting('PULSE_SERVER');
  if (configuredPulse) {
    env.PULSE_SERVER = configuredPulse;
  } else if (!env.PULSE_SERVER) {
    const nativeSock = path.join(effectiveRuntimeDir, 'pulse', 'native');
    if (fs.existsSync(nativeSock)) {
      env.PULSE_SERVER = `unix:${nativeSock}`;
    }
  }
  return env;
}

function safeTokenMatches(candidate, expected) {
  if (!candidate || !expected || typeof candidate !== 'string' || typeof expected !== 'string') {
    return false;
  }
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function getAllowedExtraOrigins() {
  return getMonitorSetting('ALLOWED_MONITOR_ORIGINS')
    .split(',')
    .map((item) => item.trim().replace(/\/+$/, '').toLowerCase())
    .filter(Boolean);
}

function isAllowedOrigin(req) {
  const originHeader = req.headers.origin;
  if (!originHeader) return false;
  try {
    const parsedOrigin = new URL(originHeader);
    if (parsedOrigin.protocol !== 'https:' && parsedOrigin.protocol !== 'http:') return false;
    const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    if (rawHost && parsedOrigin.host.toLowerCase() === rawHost) return true;
    return getAllowedExtraOrigins().includes(parsedOrigin.origin.toLowerCase());
  } catch {
    return false;
  }
}

function isSameOriginOrAllowed(req) {
  if (req.headers.origin) {
    return isAllowedOrigin(req);
  }
  const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return false;
  }
  const referer = String(req.headers.referer || '').trim();
  if (referer) {
    try {
      const refUrl = new URL(referer);
      const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
        .split(',')[0]
        .trim()
        .toLowerCase();
      if (rawHost && refUrl.host.toLowerCase() === rawHost) return true;
      if (getAllowedExtraOrigins().includes(refUrl.origin.toLowerCase())) return true;
      return false;
    } catch {
      return false;
    }
  }
  return true;
}

function readCookieValue(req, name) {
  const header = String(req.headers.cookie || '');
  if (!header) return '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      const rawVal = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(rawVal);
      } catch {
        return rawVal;
      }
    }
  }
  return '';
}

function isTokenOrSessionAuthorized(req, providedToken, isAuthorizedRequest) {
  const configuredToken = getMonitorSetting('KIOSK_MONITOR_TOKEN');
  const tokenOk = Boolean(configuredToken && safeTokenMatches(providedToken, configuredToken));
  const sessionOk =
    typeof isAuthorizedRequest === 'function' ? Boolean(isAuthorizedRequest(req)) : false;
  return tokenOk || sessionOk;
}

function resolveVncUpstreamTarget(pathname) {
  if (
    pathname === '/management/monitor/hologram' ||
    pathname === '/management/monitor/websockify'
  ) {
    return HOLOGRAM_LOCAL_TARGET;
  }
  if (pathname === '/management/monitor/kiosk') {
    return KIOSK_LOCAL_TARGET;
  }
  return null;
}

// ============================================================================
// Minimal Zero-Dependency RFC 6455 Binary WebSocket Framing for PCM Audio
// ============================================================================

function encodeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || '');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendWsBinary(socket, payloadBuf, maxBufferedBytes = 192 * 1024) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  // Drop stale frames if client network is backed up so playback never accumulates lag
  if (maxBufferedBytes > 0 && socket.writableLength > maxBufferedBytes) return false;
  try {
    socket.write(encodeWsFrame(0x02, payloadBuf));
    return true;
  } catch {
    return false;
  }
}

function sendWsText(socket, text) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  try {
    socket.write(encodeWsFrame(0x01, Buffer.from(String(text || ''), 'utf8')));
    return true;
  } catch {
    return false;
  }
}

function acceptRawWebSocket(req, socket, head, { onBinary, onText, onClose }) {
  const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
  if (!wsKey) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return false;
  }

  const acceptKey = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`
  );
  if (typeof socket.setNoDelay === 'function') {
    socket.setNoDelay(true);
  }

  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    if (typeof onClose === 'function') onClose();
  };

  let rxBuf = Buffer.alloc(0);
  const processBuffer = () => {
    while (rxBuf.length >= 2) {
      const b0 = rxBuf[0];
      const b1 = rxBuf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (rxBuf.length < offset + 2) return;
        payloadLen = rxBuf.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (rxBuf.length < offset + 8) return;
        const bigLen = rxBuf.readBigUInt64BE(offset);
        if (bigLen > BigInt(1024 * 1024)) {
          socket.destroy();
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      if (payloadLen > 1024 * 1024) {
        socket.destroy();
        return;
      }

      let mask = null;
      if (masked) {
        if (rxBuf.length < offset + 4) return;
        mask = rxBuf.subarray(offset, offset + 4);
        offset += 4;
      }

      if (rxBuf.length < offset + payloadLen) return;

      const rawPayload = rxBuf.subarray(offset, offset + payloadLen);
      rxBuf = rxBuf.subarray(offset + payloadLen);

      let payload;
      if (mask) {
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = rawPayload[i] ^ mask[i & 3];
        }
      } else {
        payload = rawPayload;
      }

      if (opcode === 0x08) {
        try {
          socket.write(encodeWsFrame(0x08, Buffer.alloc(0)));
        } catch {
          // Ignore close write errors
        }
        socket.end();
        finish();
        return;
      }
      if (opcode === 0x09) {
        try {
          socket.write(encodeWsFrame(0x0a, payload));
        } catch {
          // Ignore pong write errors
        }
      } else if (opcode === 0x01 && payload.length > 0) {
        if (typeof onText === 'function') onText(payload.toString('utf8'));
      } else if ((opcode === 0x02 || opcode === 0x00) && payload.length > 0) {
        if (typeof onBinary === 'function') onBinary(payload);
      }
    }
  };

  socket.on('data', (chunk) => {
    if (closed) return;
    rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk;
    processBuffer();
  });
  socket.on('close', finish);
  socket.on('end', finish);
  socket.on('error', finish);

  if (head && head.length > 0) {
    rxBuf = Buffer.from(head);
    processBuffer();
  }
  return true;
}

// ============================================================================
// PulseAudio / PipeWire Two-Way Audio Bridges (Hologram Speakers & Virtual Mic)
// ============================================================================

function resolveDefaultMonitorSource(env) {
  const override = getMonitorSetting('HOLOGRAM_AUDIO_SOURCE');
  if (override && /^[a-zA-Z0-9._:@\-]+$/.test(override)) {
    return Promise.resolve(override);
  }
  return new Promise((resolve) => {
    execFile('/usr/bin/pactl', ['get-default-sink'], { env, timeout: 2500 }, (err, stdout) => {
      const sink = !err ? String(stdout || '').trim() : '';
      if (sink && /^[a-zA-Z0-9._:\-]+$/.test(sink)) {
        resolve(`${sink}.monitor`);
        return;
      }
      execFile('/usr/bin/pactl', ['info'], { env, timeout: 2500 }, (err2, stdout2) => {
        if (!err2 && stdout2) {
          const match = String(stdout2).match(/^Default Sink:\s*(\S+)/m);
          if (match && match[1] && /^[a-zA-Z0-9._:\-]+$/.test(match[1])) {
            resolve(`${match[1]}.monitor`);
            return;
          }
        }
        resolve('@DEFAULT_MONITOR@');
      });
    });
  });
}

function createAudioBridge() {
  const audioOutClients = new Set();
  let parecProc = null;
  let parecStarting = false;

  let activeMicSocket = null;
  let pacatProc = null;

  const stopParecIfIdle = () => {
    if (audioOutClients.size === 0 && parecProc) {
      try {
        parecProc.kill('SIGTERM');
      } catch {
        // Ignore cleanup errors
      }
      parecProc = null;
    }
  };

  const ensureParecRunning = async () => {
    if (parecProc || parecStarting || audioOutClients.size === 0) return;
    parecStarting = true;
    try {
      const env = getPulseAudioEnv();
      const monitorDevice = await resolveDefaultMonitorSource(env);
      if (audioOutClients.size === 0) return;

      const proc = spawn(
        '/usr/bin/parec',
        [
          '--format=s16le',
          `--rate=${AUDIO_SAMPLE_RATE}`,
          '--channels=1',
          '--latency-msec=40',
          `--device=${monitorDevice}`,
        ],
        { env, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      parecProc = proc;

      let leftover = Buffer.alloc(0);
      proc.stdout.on('data', (chunk) => {
        if (audioOutClients.size === 0) {
          stopParecIfIdle();
          return;
        }
        // Keep Int16 sample alignment (even byte length)
        const combined = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
        const evenLen = combined.length & ~1;
        leftover = combined.length > evenLen ? combined.subarray(evenLen) : Buffer.alloc(0);
        if (evenLen <= 0) return;
        const aligned = combined.subarray(0, evenLen);
        for (const client of audioOutClients) {
          sendWsBinary(client, aligned);
        }
      });

      proc.stderr.on('data', (d) => {
        const msg = String(d || '').trim();
        if (msg) console.warn('[live-monitor] parec:', msg);
      });

      proc.on('exit', () => {
        if (parecProc === proc) parecProc = null;
        // If listeners are still attached, restart capture cleanly after 1.5s
        if (audioOutClients.size > 0) {
          setTimeout(() => void ensureParecRunning(), 1500);
        }
      });

      proc.on('error', (err) => {
        console.error('[live-monitor] parec spawn error:', err.message);
        if (parecProc === proc) parecProc = null;
      });
    } finally {
      parecStarting = false;
    }
  };

  const stopMicProcess = () => {
    if (pacatProc) {
      try {
        pacatProc.stdin.end();
      } catch {
        // Ignore
      }
      try {
        pacatProc.kill('SIGTERM');
      } catch {
        // Ignore
      }
      pacatProc = null;
    }
  };

  return {
    handleAudioOut(req, socket, head) {
      const ok = acceptRawWebSocket(req, socket, head, {
        onClose: () => {
          audioOutClients.delete(socket);
          stopParecIfIdle();
        },
      });
      if (!ok) return;
      audioOutClients.add(socket);
      void ensureParecRunning();
    },

    handleAudioIn(req, socket, head) {
      if (activeMicSocket && !activeMicSocket.destroyed) {
        socket.write('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      const rawSink = getMonitorSetting('HOLOGRAM_MIC_SINK') || DEFAULT_MIC_SINK;
      const safeSink = /^[a-zA-Z0-9._:\-]+$/.test(rawSink) ? rawSink : DEFAULT_MIC_SINK;
      const env = getPulseAudioEnv();

      const proc = spawn(
        '/usr/bin/pacat',
        [
          '--playback',
          '--format=s16le',
          `--rate=${AUDIO_SAMPLE_RATE}`,
          '--channels=1',
          '--latency-msec=40',
          `--device=${safeSink}`,
        ],
        { env, stdio: ['pipe', 'ignore', 'pipe'] }
      );

      let micEnded = false;
      const cleanupMic = () => {
        if (micEnded) return;
        micEnded = true;
        if (activeMicSocket === socket) activeMicSocket = null;
        if (pacatProc === proc) {
          stopMicProcess();
        } else {
          try {
            proc.kill('SIGTERM');
          } catch {
            // Ignore
          }
        }
      };

      proc.stderr.on('data', (d) => {
        const msg = String(d || '').trim();
        if (msg) console.warn('[live-monitor] pacat:', msg);
      });
      proc.on('error', (err) => {
        console.error('[live-monitor] pacat spawn error:', err.message);
        cleanupMic();
        if (!socket.destroyed) socket.destroy();
      });
      proc.on('exit', () => {
        cleanupMic();
        if (!socket.destroyed) socket.end();
      });

      const ok = acceptRawWebSocket(req, socket, head, {
        onBinary: (pcmBuf) => {
          if (micEnded || !proc.stdin || !proc.stdin.writable) return;
          // Drop chunk if pipe is temporarily backed up to keep voice real-time
          if (proc.stdin.writableLength > 64 * 1024) return;
          const evenLen = pcmBuf.length & ~1;
          if (evenLen <= 0) return;
          try {
            proc.stdin.write(evenLen === pcmBuf.length ? pcmBuf : pcmBuf.subarray(0, evenLen));
          } catch {
            // Ignore write race
          }
        },
        onClose: cleanupMic,
      });

      if (!ok) {
        cleanupMic();
        return;
      }

      activeMicSocket = socket;
      pacatProc = proc;
    },
  };
}

// ============================================================================
// Low-Latency H.264 fMP4 Screen Streaming & Instant X11/XTest Kiosk Input
// ============================================================================

const KIOSK_X11_ENV_DETECT_SNIPPET = [
  'MAIN_PID=""',
  'for p in $(pgrep -f "chrom" 2>/dev/null || true); do',
  '  [ -r "/proc/${p}/cmdline" ] || continue',
  '  cmd_str="$(tr "\\0" " " < "/proc/${p}/cmdline" 2>/dev/null || true)"',
  '  case "$cmd_str" in *--type=*|*crashpad*|*nacl_helper*|*pgrep*) continue ;; *chromium*|*google-chrome*|*chrome*) MAIN_PID="$p"; break ;; esac',
  'done',
  'if [ -z "$MAIN_PID" ]; then',
  '  for sp in lxpanel pcmanfm openbox labwc wayfire xfce4-session; do',
  '    MAIN_PID="$(pgrep -u "$USER" -x "$sp" 2>/dev/null | head -n1 || true)"',
  '    [ -n "$MAIN_PID" ] && break',
  '  done',
  'fi',
  'DISP=":0"; XAUTH="$HOME/.Xauthority"',
  'if [ -n "$MAIN_PID" ] && [ -r "/proc/${MAIN_PID}/environ" ]; then',
  '  v="$(tr "\\0" "\\n" < "/proc/${MAIN_PID}/environ" 2>/dev/null | grep -m1 "^DISPLAY=" | cut -d= -f2- || true)"; [ -n "$v" ] && DISP="$v"',
  '  v="$(tr "\\0" "\\n" < "/proc/${MAIN_PID}/environ" 2>/dev/null | grep -m1 "^XAUTHORITY=" | cut -d= -f2- || true)"; [ -n "$v" ] && XAUTH="$v"',
  'fi',
  'export DISPLAY="$DISP"',
  '[ -r "$XAUTH" ] && export XAUTHORITY="$XAUTH"',
].join('\n');

const X11_SIZE_PYTHON_ONELINER =
  'import ctypes,os,sys; ' +
  'x=ctypes.CDLL("libX11.so.6"); ' +
  'x.XOpenDisplay.argtypes=[ctypes.c_char_p]; x.XOpenDisplay.restype=ctypes.c_void_p; ' +
  'x.XDefaultScreen.argtypes=[ctypes.c_void_p]; x.XDefaultScreen.restype=ctypes.c_int; ' +
  'x.XDisplayWidth.argtypes=[ctypes.c_void_p,ctypes.c_int]; x.XDisplayWidth.restype=ctypes.c_int; ' +
  'x.XDisplayHeight.argtypes=[ctypes.c_void_p,ctypes.c_int]; x.XDisplayHeight.restype=ctypes.c_int; ' +
  'd=x.XOpenDisplay((os.environ.get("DISPLAY") or ":0").encode()); ' +
  'sys.exit(1) if not d else None; ' +
  's=x.XDefaultScreen(d); ' +
  'print(f"{x.XDisplayWidth(d,s)}x{x.XDisplayHeight(d,s)}")';

const KIOSK_XTEST_DAEMON_PY = `
import ctypes, os, sys, time
x11 = ctypes.CDLL("libX11.so.6")
xtst = ctypes.CDLL("libXtst.so.6")
x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
x11.XOpenDisplay.restype = ctypes.c_void_p
x11.XDefaultScreen.argtypes = [ctypes.c_void_p]
x11.XDefaultScreen.restype = ctypes.c_int
x11.XDisplayWidth.argtypes = [ctypes.c_void_p, ctypes.c_int]
x11.XDisplayWidth.restype = ctypes.c_int
x11.XDisplayHeight.argtypes = [ctypes.c_void_p, ctypes.c_int]
x11.XDisplayHeight.restype = ctypes.c_int
x11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
x11.XSync.restype = ctypes.c_int
x11.XStringToKeysym.argtypes = [ctypes.c_char_p]
x11.XStringToKeysym.restype = ctypes.c_ulong
x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
x11.XKeysymToKeycode.restype = ctypes.c_uint
xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
xtst.XTestFakeMotionEvent.restype = ctypes.c_int
xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
xtst.XTestFakeButtonEvent.restype = ctypes.c_int
xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
xtst.XTestFakeKeyEvent.restype = ctypes.c_int

disp_name = (os.environ.get("DISPLAY") or ":0").encode()
dpy = x11.XOpenDisplay(disp_name)
if not dpy:
    sys.stderr.write("NO_DISPLAY\\n")
    sys.exit(2)
scr = x11.XDefaultScreen(dpy)
w = max(1, int(x11.XDisplayWidth(dpy, scr)))
h = max(1, int(x11.XDisplayHeight(dpy, scr)))
sys.stdout.write(f"READY {w} {h}\\n")
sys.stdout.flush()

def to_px(nx, ny):
    px = max(0, min(w - 1, int(round(float(nx) * (w - 1)))))
    py = max(0, min(h - 1, int(round(float(ny) * (h - 1)))))
    return px, py

for raw in sys.stdin:
    parts = raw.strip().split()
    if not parts:
        continue
    op = parts[0]
    try:
        if op == "m" and len(parts) >= 3:
            px, py = to_px(parts[1], parts[2])
            xtst.XTestFakeMotionEvent(dpy, -1, px, py, 0)
            x11.XSync(dpy, 0)
        elif op == "d" and len(parts) >= 4:
            px, py = to_px(parts[1], parts[2])
            btn = max(1, min(9, int(parts[3])))
            xtst.XTestFakeMotionEvent(dpy, -1, px, py, 0)
            xtst.XTestFakeButtonEvent(dpy, btn, 1, 0)
            x11.XSync(dpy, 0)
        elif op == "u" and len(parts) >= 4:
            px, py = to_px(parts[1], parts[2])
            btn = max(1, min(9, int(parts[3])))
            xtst.XTestFakeMotionEvent(dpy, -1, px, py, 0)
            xtst.XTestFakeButtonEvent(dpy, btn, 0, 0)
            x11.XSync(dpy, 0)
        elif op == "c" and len(parts) >= 4:
            px, py = to_px(parts[1], parts[2])
            btn = max(1, min(9, int(parts[3])))
            xtst.XTestFakeMotionEvent(dpy, -1, px, py, 0)
            xtst.XTestFakeButtonEvent(dpy, btn, 1, 0)
            x11.XSync(dpy, 0)
            time.sleep(0.015)
            xtst.XTestFakeButtonEvent(dpy, btn, 0, 0)
            x11.XSync(dpy, 0)
        elif op == "w" and len(parts) >= 4:
            px, py = to_px(parts[1], parts[2])
            btn = 5 if int(parts[3]) > 0 else 4
            xtst.XTestFakeMotionEvent(dpy, -1, px, py, 0)
            xtst.XTestFakeButtonEvent(dpy, btn, 1, 0)
            xtst.XTestFakeButtonEvent(dpy, btn, 0, 0)
            x11.XSync(dpy, 0)
        elif op == "k" and len(parts) >= 3:
            sym = x11.XStringToKeysym(parts[1].encode())
            if sym:
                kc = x11.XKeysymToKeycode(dpy, sym)
                if kc:
                    xtst.XTestFakeKeyEvent(dpy, kc, 1 if int(parts[2]) else 0, 0)
                    x11.XSync(dpy, 0)
        elif op == "p":
            sys.stdout.write("PONG\\n")
            sys.stdout.flush()
    except Exception:
        pass
`.trim();

function findExecutablePath(candidates) {
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch {
      // Ignore stat error
    }
  }
  return '';
}

function getLocalFfmpegPath() {
  return findExecutablePath(['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/bin/ffmpeg']);
}

function probeLocalX11Config() {
  return new Promise((resolve) => {
    const display = process.env.DISPLAY || ':0';
    const xauthCandidates = [
      process.env.XAUTHORITY || '',
      path.join(os.homedir(), '.Xauthority'),
      '/home/teamhd/.Xauthority',
      '/home/heritage_hologram/.Xauthority',
      '/var/run/lightdm/root/:0',
      '',
    ].filter((v, idx, arr) => arr.indexOf(v) === idx);

    const tryNext = (idx) => {
      if (idx >= xauthCandidates.length) {
        resolve({ ok: false, display, xauthority: '', width: 0, height: 0 });
        return;
      }
      const xauth = xauthCandidates[idx];
      if (xauth) {
        try {
          fs.accessSync(xauth, fs.constants.R_OK);
        } catch {
          tryNext(idx + 1);
          return;
        }
      }
      const env = { ...process.env, DISPLAY: display };
      if (xauth) env.XAUTHORITY = xauth;
      else delete env.XAUTHORITY;

      const finishIfSize = (raw) => {
        const m = String(raw || '').match(/(\d{3,5})x(\d{3,5})/);
        if (m) {
          const width = parseInt(m[1], 10);
          const height = parseInt(m[2], 10);
          if (width >= 320 && height >= 240 && width <= 7680 && height <= 7680) {
            resolve({ ok: true, display, xauthority: xauth, width, height });
            return true;
          }
        }
        return false;
      };

      execFile('/usr/bin/python3', ['-c', X11_SIZE_PYTHON_ONELINER], { env, timeout: 2000 }, (err, stdout) => {
        if (!err && finishIfSize(stdout)) return;
        execFile('/usr/bin/xdpyinfo', ['-display', display], { env, timeout: 2000 }, (err2, stdout2) => {
          if (!err2) {
            const dimLine = String(stdout2 || '').match(/dimensions:\s+(\d+x\d+)/i);
            if (dimLine && finishIfSize(dimLine[1])) return;
          }
          tryNext(idx + 1);
        });
      });
    };

    tryNext(0);
  });
}

function mdatContainsH264Idr(mdatBuf) {
  if (!Buffer.isBuffer(mdatBuf) || mdatBuf.length < 13) return false;
  let offset = 8;
  const firstSize = mdatBuf.readUInt32BE(0);
  if (firstSize === 1) {
    offset = 16;
  }
  while (offset + 5 <= mdatBuf.length) {
    const nalLen = mdatBuf.readUInt32BE(offset);
    offset += 4;
    if (nalLen <= 0 || offset + nalLen > mdatBuf.length) break;
    const nalType = mdatBuf[offset] & 0x1f;
    if (nalType === 5) return true;
    offset += nalLen;
  }
  return false;
}

function createFmp4StreamChannel({ name, spawnProducer }) {
  // Each client entry: { socket, initialized: boolean, waitingForKeyframe: boolean }
  const clients = new Map();
  let producerProc = null;
  let starting = false;
  let idleStopTimer = null;
  let restartTimer = null;
  let consecutiveFailures = 0;

  let initBoxes = [];
  let initSegmentBuf = null;
  let pendingMoof = null;
  let currentGop = [];
  let rawBuf = Buffer.alloc(0);
  let fragmentCounter = 0;

  const resetParserState = () => {
    initBoxes = [];
    initSegmentBuf = null;
    pendingMoof = null;
    currentGop = [];
    rawBuf = Buffer.alloc(0);
    fragmentCounter = 0;
  };

  const stopProducer = () => {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (producerProc) {
      const p = producerProc;
      producerProc = null;
      try {
        p.kill('SIGTERM');
      } catch {
        // Ignore
      }
      setTimeout(() => {
        try {
          if (!p.killed) p.kill('SIGKILL');
        } catch {
          // Ignore
        }
      }, 1000);
    }
    resetParserState();
  };

  const scheduleStopIfIdle = () => {
    if (clients.size > 0) return;
    if (idleStopTimer) clearTimeout(idleStopTimer);
    idleStopTimer = setTimeout(() => {
      idleStopTimer = null;
      if (clients.size === 0) {
        stopProducer();
      }
    }, 1800);
  };

  const failAllClients = (reason) => {
    for (const [sock] of clients) {
      try {
        sendWsText(sock, JSON.stringify({ t: 'error', reason }));
        sock.write(encodeWsFrame(0x08, Buffer.alloc(0)));
        sock.end();
      } catch {
        // Ignore
      }
    }
    clients.clear();
    stopProducer();
  };

  const pushInitToClient = (entry) => {
    if (!initSegmentBuf || entry.initialized) return;
    if (sendWsBinary(entry.socket, initSegmentBuf, 0)) {
      entry.initialized = true;
      if (currentGop.length > 0) {
        for (const frag of currentGop) {
          sendWsBinary(entry.socket, frag, 1024 * 1024);
        }
        entry.waitingForKeyframe = false;
      } else {
        entry.waitingForKeyframe = true;
      }
    }
  };

  const handleFragment = (fragBuf, isKeyframe) => {
    fragmentCounter += 1;
    if (isKeyframe || fragmentCounter === 1) {
      currentGop = [fragBuf];
    } else if (currentGop.length > 0 && currentGop.length < 45) {
      currentGop.push(fragBuf);
    }

    for (const [sock, entry] of clients) {
      if (sock.destroyed || !sock.writable) {
        clients.delete(sock);
        continue;
      }
      if (!entry.initialized) {
        if (!initSegmentBuf) continue;
        if (!sendWsBinary(sock, initSegmentBuf, 0)) continue;
        entry.initialized = true;
        entry.waitingForKeyframe = true;
      }
      if (entry.waitingForKeyframe) {
        if (!isKeyframe) continue;
        entry.waitingForKeyframe = false;
      }
      // If client TCP send queue is backed up (>512KB), drop until next keyframe (~1s) so latency NEVER drifts
      if (sock.writableLength > 512 * 1024) {
        if (!isKeyframe) {
          entry.waitingForKeyframe = true;
          continue;
        }
      }
      sendWsBinary(sock, fragBuf, 1024 * 1024);
    }
  };

  const parseIncomingMp4Chunk = (chunk) => {
    rawBuf = rawBuf.length > 0 ? Buffer.concat([rawBuf, chunk]) : chunk;
    while (rawBuf.length >= 8) {
      let boxSize = rawBuf.readUInt32BE(0);
      const boxType = rawBuf.toString('ascii', 4, 8);
      if (boxSize === 1) {
        if (rawBuf.length < 16) return;
        const bigSize = rawBuf.readBigUInt64BE(8);
        if (bigSize > BigInt(16 * 1024 * 1024)) {
          rawBuf = Buffer.alloc(0);
          return;
        }
        boxSize = Number(bigSize);
      }
      if (boxSize < 8 || boxSize > 16 * 1024 * 1024) {
        rawBuf = Buffer.alloc(0);
        return;
      }
      if (rawBuf.length < boxSize) return;

      const box = rawBuf.subarray(0, boxSize);
      rawBuf = rawBuf.subarray(boxSize);

      if (boxType === 'ftyp' || boxType === 'moov') {
        initBoxes.push(Buffer.from(box));
        if (boxType === 'moov') {
          initSegmentBuf = Buffer.concat(initBoxes);
          for (const [, entry] of clients) {
            pushInitToClient(entry);
          }
        }
      } else if (boxType === 'moof') {
        pendingMoof = Buffer.from(box);
      } else if (boxType === 'mdat' && pendingMoof) {
        const mdatCopy = Buffer.from(box);
        const fragBuf = Buffer.concat([pendingMoof, mdatCopy]);
        pendingMoof = null;
        const isKeyframe = mdatContainsH264Idr(mdatCopy);
        handleFragment(fragBuf, isKeyframe);
      }
    }
  };

  const ensureRunning = async () => {
    if (producerProc || starting || clients.size === 0) return;
    starting = true;
    try {
      resetParserState();
      const spawned = await spawnProducer();
      if (clients.size === 0) {
        if (spawned && spawned.proc) {
          try {
            spawned.proc.kill('SIGTERM');
          } catch {
            // Ignore
          }
        }
        return;
      }
      if (!spawned || !spawned.proc) {
        failAllClients(spawned?.error || `${name} video stream unavailable`);
        return;
      }

      const proc = spawned.proc;
      producerProc = proc;
      let gotAnyOutput = false;
      let stderrTail = '';

      proc.stdout.on('data', (chunk) => {
        if (producerProc !== proc) return;
        if (!gotAnyOutput) {
          gotAnyOutput = true;
          consecutiveFailures = 0;
        }
        parseIncomingMp4Chunk(chunk);
      });

      proc.stderr.on('data', (d) => {
        const text = String(d || '').trim();
        if (text) {
          stderrTail = (stderrTail + ' ' + text).slice(-320);
        }
      });

      proc.on('error', (err) => {
        console.warn(`[live-monitor] ${name} video spawn error:`, err.message);
        if (producerProc === proc) producerProc = null;
        failAllClients(err.message);
      });

      proc.on('exit', (code) => {
        if (producerProc === proc) producerProc = null;
        if (clients.size === 0) return;
        consecutiveFailures += 1;
        if (!gotAnyOutput || consecutiveFailures >= 3) {
          console.warn(`[live-monitor] ${name} video exited (${code}): ${stderrTail}`);
          failAllClients(stderrTail || `${name} video encoder exited (${code})`);
          return;
        }
        restartTimer = setTimeout(() => {
          restartTimer = null;
          void ensureRunning();
        }, 800);
      });
    } finally {
      starting = false;
    }
  };

  return {
    handleWebSocket(req, socket, head) {
      if (idleStopTimer) {
        clearTimeout(idleStopTimer);
        idleStopTimer = null;
      }
      const entry = { socket, initialized: false, waitingForKeyframe: true };
      const ok = acceptRawWebSocket(req, socket, head, {
        onClose: () => {
          clients.delete(socket);
          scheduleStopIfIdle();
        },
      });
      if (!ok) return;

      clients.set(socket, entry);
      if (initSegmentBuf) {
        pushInitToClient(entry);
      } else {
        void ensureRunning();
      }
    },
    stop: stopProducer,
  };
}

function createLowLatencyVideoBridge() {
  const hologramChannel = createFmp4StreamChannel({
    name: 'hologram',
    spawnProducer: async () => {
      const ffmpegPath = getLocalFfmpegPath();
      if (!ffmpegPath) {
        return { proc: null, error: 'ffmpeg is not installed on HoloBox' };
      }
      const x11 = await probeLocalX11Config();
      if (!x11.ok) {
        return { proc: null, error: 'Unable to access HoloBox X11 display :0' };
      }
      const env = { ...process.env, DISPLAY: x11.display };
      if (x11.xauthority) env.XAUTHORITY = x11.xauthority;
      else delete env.XAUTHORITY;

      const args = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-fflags',
        'nobuffer',
        '-flags',
        'low_delay',
        '-f',
        'x11grab',
        '-framerate',
        '30',
        '-video_size',
        `${x11.width}x${x11.height}`,
        '-draw_mouse',
        '0',
        '-i',
        `${x11.display}.0`,
        '-vf',
        "scale='if(gt(iw,ih),min(960,iw),-2)':'if(gt(iw,ih),-2,min(960,ih))':flags=fast_bilinear,format=yuv420p",
        '-an',
        '-c:v',
        'libx264',
        '-profile:v',
        'baseline',
        '-level',
        '3.1',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-threads',
        '4',
        '-b:v',
        '1500k',
        '-maxrate',
        '2000k',
        '-bufsize',
        '900k',
        '-g',
        '30',
        '-keyint_min',
        '30',
        '-sc_threshold',
        '0',
        '-bf',
        '0',
        '-f',
        'mp4',
        '-movflags',
        'frag_keyframe+empty_moov+default_base_moof+flush_packets',
        '-frag_duration',
        '33333',
        '-min_frag_duration',
        '1',
        'pipe:1',
      ];
      const proc = spawn(ffmpegPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
      return { proc };
    },
  });

  const kioskChannel = createFmp4StreamChannel({
    name: 'kiosk',
    spawnProducer: async () => {
      const remoteScript = [
        'set -e',
        'command -v ffmpeg >/dev/null 2>&1 || { echo "NO_FFMPEG" >&2; exit 127; }',
        // Ensure no stale/orphaned capture ffmpeg is burning Kiosk Pi CPU
        "pkill -f 'ffmpeg.*x11grab.*pipe:1' 2>/dev/null || true",
        KIOSK_X11_ENV_DETECT_SNIPPET,
        `SZ="$(python3 -c '${X11_SIZE_PYTHON_ONELINER.replace(/'/g, "'\\''")}' 2>/dev/null || xdpyinfo -display "$DISPLAY" 2>/dev/null | awk '/dimensions:/{print $2; exit}' || true)"`,
        '[ -n "$SZ" ] || { echo "NO_X11_SIZE" >&2; exit 2; }',
        // Low-priority, lightweight 12fps single-thread capture so Kiosk Chromium touch/clicks stay instantaneous
        'exec nice -n 15 ffmpeg -hide_banner -loglevel error -fflags nobuffer -flags low_delay -f x11grab -framerate 12 -video_size "$SZ" -draw_mouse 1 -i "${DISPLAY}.0" ' +
          '-vf "scale=\'if(gt(iw,ih),min(720,iw),-2)\':\'if(gt(iw,ih),-2,min(720,ih))\':flags=fast_bilinear,format=yuv420p" ' +
          '-an -c:v libx264 -profile:v baseline -level 3.1 -preset ultrafast -tune zerolatency -threads 1 ' +
          '-b:v 500k -maxrate 750k -bufsize 350k -g 24 -keyint_min 24 -sc_threshold 0 -bf 0 ' +
          '-f mp4 -movflags frag_keyframe+empty_moov+default_base_moof+flush_packets -frag_duration 83333 -min_frag_duration 1 pipe:1',
      ].join('\n');

      const proc = spawn(
        '/usr/bin/ssh',
        [
          '-T',
          '-o',
          'BatchMode=yes',
          '-o',
          'ConnectTimeout=5',
          '-o',
          'Compression=no',
          '-o',
          'IPQoS=lowdelay',
          '-o',
          'TCPKeepAlive=yes',
          '-o',
          'ServerAliveInterval=15',
          '-o',
          'ServerAliveCountMax=3',
          KIOSK_SSH_TARGET,
          'bash -s',
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] }
      );
      proc.stdin.end(remoteScript + '\n');
      return { proc };
    },
  });

  return {
    handleHologramVideo(req, socket, head) {
      hologramChannel.handleWebSocket(req, socket, head);
    },
    handleKioskVideo(req, socket, head) {
      kioskChannel.handleWebSocket(req, socket, head);
    },
  };
}

function createInstantInputBridge() {
  const clients = new Set();
  let workerProc = null;
  let workerReady = false;
  let workerScreen = { width: 0, height: 0 };
  let idleStopTimer = null;
  let restartTimer = null;
  let stdoutBuf = '';

  const broadcastJson = (payload) => {
    const text = JSON.stringify(payload);
    for (const sock of clients) {
      sendWsText(sock, text);
    }
  };

  const stopWorker = () => {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    workerReady = false;
    if (workerProc) {
      const p = workerProc;
      workerProc = null;
      try {
        p.stdin.end();
      } catch {
        // Ignore
      }
      try {
        p.kill('SIGTERM');
      } catch {
        // Ignore
      }
    }
  };

  const scheduleIdleStop = () => {
    if (clients.size > 0) return;
    if (idleStopTimer) clearTimeout(idleStopTimer);
    idleStopTimer = setTimeout(() => {
      idleStopTimer = null;
      if (clients.size === 0) {
        stopWorker();
      }
    }, 10000);
  };

  let consecutiveStartupFailures = 0;

  const ensureWorker = () => {
    if (workerProc || clients.size === 0) return;
    workerReady = false;
    stdoutBuf = '';

    const encodedPy = Buffer.from(KIOSK_XTEST_DAEMON_PY, 'utf8').toString('base64');
    const remoteLauncher = [
      KIOSK_X11_ENV_DETECT_SNIPPET,
      `PY_CODE="$(printf '%s' '${encodedPy}' | base64 -d)"`,
      'exec python3 -u -c "$PY_CODE"',
    ].join('\n');

    const proc = spawn(
      '/usr/bin/ssh',
      [
        '-T',
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=5',
        '-o',
        'Compression=no',
        '-o',
        'IPQoS=lowdelay',
        '-o',
        'TCPKeepAlive=yes',
        '-o',
        'ServerAliveInterval=15',
        '-o',
        'ServerAliveCountMax=3',
        KIOSK_SSH_TARGET,
        remoteLauncher,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    workerProc = proc;
    let reachedReady = false;

    proc.stdout.on('data', (chunk) => {
      if (workerProc !== proc) return;
      stdoutBuf += chunk.toString('utf8');
      let nlIdx;
      while ((nlIdx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nlIdx).trim();
        stdoutBuf = stdoutBuf.slice(nlIdx + 1);
        const m = line.match(/^READY\s+(\d+)\s+(\d+)$/);
        if (m) {
          reachedReady = true;
          consecutiveStartupFailures = 0;
          workerReady = true;
          workerScreen = { width: parseInt(m[1], 10), height: parseInt(m[2], 10) };
          broadcastJson({ t: 'ready', width: workerScreen.width, height: workerScreen.height });
        }
      }
    });

    proc.stderr.on('data', (d) => {
      const msg = String(d || '').trim();
      if (msg) console.warn('[live-monitor] kiosk-input:', msg);
    });

    proc.on('error', (err) => {
      console.warn('[live-monitor] kiosk-input ssh error:', err.message);
      if (workerProc === proc) {
        workerProc = null;
        workerReady = false;
      }
      broadcastJson({ t: 'unavailable' });
    });

    proc.on('exit', () => {
      if (workerProc === proc) {
        workerProc = null;
        workerReady = false;
      }
      if (!reachedReady) {
        consecutiveStartupFailures += 1;
        broadcastJson({ t: 'unavailable' });
      }
      if (clients.size > 0 && consecutiveStartupFailures < 4) {
        restartTimer = setTimeout(() => {
          restartTimer = null;
          ensureWorker();
        }, reachedReady ? 1000 : 2500);
      }
    });
  };

  const clamp01 = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(1, n));
  };

  const writeCommand = (line) => {
    if (!workerProc || !workerProc.stdin || !workerProc.stdin.writable) {
      ensureWorker();
      return false;
    }
    try {
      workerProc.stdin.write(line + '\n');
      return true;
    } catch {
      return false;
    }
  };

  const handleInputMessage = (rawText) => {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    const t = String(msg.t || '');
    if (t === 'ping') {
      writeCommand('p');
      return;
    }
    if (t === 'move') {
      writeCommand(`m ${clamp01(msg.nx).toFixed(5)} ${clamp01(msg.ny).toFixed(5)}`);
      return;
    }
    if (t === 'down' || t === 'up' || t === 'click') {
      const btn = Math.max(1, Math.min(5, parseInt(msg.b, 10) || 1));
      const code = t === 'down' ? 'd' : t === 'up' ? 'u' : 'c';
      writeCommand(`${code} ${clamp01(msg.nx).toFixed(5)} ${clamp01(msg.ny).toFixed(5)} ${btn}`);
      return;
    }
    if (t === 'wheel') {
      const dir = Number(msg.dir) >= 0 ? 1 : -1;
      writeCommand(`w ${clamp01(msg.nx).toFixed(5)} ${clamp01(msg.ny).toFixed(5)} ${dir}`);
      return;
    }
    if (t === 'key') {
      const sym = String(msg.sym || '').trim();
      if (/^[A-Za-z0-9_]{1,32}$/.test(sym)) {
        writeCommand(`k ${sym} ${msg.down ? 1 : 0}`);
      }
    }
  };

  return {
    handleKioskInput(req, socket, head) {
      if (idleStopTimer) {
        clearTimeout(idleStopTimer);
        idleStopTimer = null;
      }
      const ok = acceptRawWebSocket(req, socket, head, {
        onText: handleInputMessage,
        onClose: () => {
          clients.delete(socket);
          scheduleIdleStop();
        },
      });
      if (!ok) return;

      clients.add(socket);
      if (workerReady && workerScreen.width > 0) {
        sendWsText(socket, JSON.stringify({ t: 'ready', width: workerScreen.width, height: workerScreen.height }));
      }
      ensureWorker();
    },
  };
}

let cachedCapabilities = null;
let cachedCapabilitiesAt = 0;

function probeMonitorCapabilities(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedCapabilities && now - cachedCapabilitiesAt < 30000) {
    return Promise.resolve(cachedCapabilities);
  }
  return new Promise(async (resolve) => {
    const localFfmpeg = Boolean(getLocalFfmpegPath());
    const localX11 = localFfmpeg ? await probeLocalX11Config() : { ok: false, width: 0, height: 0 };

    const kioskProbe = await new Promise((resKiosk) => {
      execFile(
        '/usr/bin/ssh',
        [
          '-o',
          'BatchMode=yes',
          '-o',
          'ConnectTimeout=3',
          KIOSK_SSH_TARGET,
          'printf "FF=%s PY=%s\\n" "$(command -v ffmpeg >/dev/null 2>&1 && echo 1 || echo 0)" "$(command -v python3 >/dev/null 2>&1 && echo 1 || echo 0)"',
        ],
        { timeout: 4500 },
        (err, stdout) => {
          if (err) {
            resKiosk({ reachable: false, ffmpeg: false, python3: false });
            return;
          }
          const out = String(stdout || '');
          resKiosk({
            reachable: true,
            ffmpeg: /FF=1/.test(out),
            python3: /PY=1/.test(out),
          });
        }
      );
    });

    cachedCapabilities = {
      ok: true,
      pluginVersion: PLUGIN_VERSION,
      hologramVideo: Boolean(localFfmpeg && localX11.ok),
      hologramResolution: localX11.ok ? `${localX11.width}x${localX11.height}` : '',
      kioskVideo: Boolean(kioskProbe.reachable && kioskProbe.ffmpeg),
      kioskDirectInput: Boolean(kioskProbe.reachable && kioskProbe.python3),
      kioskReachable: kioskProbe.reachable,
    };
    cachedCapabilitiesAt = Date.now();
    resolve(cachedCapabilities);
  });
}

// ============================================================================
// HTTP Reboot Endpoint
// ============================================================================

function readJsonBodyLimited(req, maxBytes = 1024) {
  return new Promise((resolve) => {
    let raw = '';
    let overflowed = false;
    req.on('data', (chunk) => {
      raw += chunk.toString('utf8');
      if (raw.length > maxBytes) {
        overflowed = true;
      }
    });
    req.on('end', () => {
      if (overflowed || !raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function triggerKioskReboot() {
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/ssh',
      [
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=5',
        KIOSK_SSH_TARGET,
        'sudo -n /sbin/reboot',
      ],
      { timeout: 8000 },
      (err, _stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, detail: 'Kiosk reboot triggered' });
          return;
        }
        const msg = String(stderr || err.message || '').trim();
        if (err.code === 255 && /closed by remote host/i.test(msg)) {
          resolve({ ok: true, detail: 'Kiosk rebooting' });
          return;
        }
        resolve({ ok: false, detail: msg || 'Kiosk reboot failed' });
      }
    );
  });
}

function sendJson(res, statusCode, payload, allowedOrigin) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  if (allowedOrigin) {
    headers['Access-Control-Allow-Origin'] = allowedOrigin;
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Vary'] = 'Origin';
  }
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(payload));
}

function readLargeJsonBodyLimited(req, maxBytes = 256 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total <= maxBytes) {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

const THEME_SYNC_DIR = path.join(__dirname, 'bharat-heritage-live-theme');
const THEME_SYNC_CSS_PATH = path.join(THEME_SYNC_DIR, 'temple-ui-sync.css');
const THEME_SYNC_OVERRIDE_JS_PATH = path.join(THEME_SYNC_DIR, 'studio-temple-override.js');
const THEME_SYNC_TEMPLE_DIR = path.join(THEME_SYNC_DIR, 'temple');

// Exact limits matching BharatHeritageLive's native /management/avatars "Create a new avatar" form
const MAX_AVATAR_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_AVATAR_VIDEO_BYTES = 500 * 1024 * 1024;
const MAX_AVATAR_TOTAL_BYTES = 1600 * 1024 * 1024;

function parseSimpleEnvFile(filePath) {
  const result = {};
  try {
    if (!fs.existsSync(filePath)) return result;
    const raw = fs.readFileSync(filePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      result[key] = val;
    }
  } catch {
    // Optional env file
  }
  return result;
}

function readLocalAppEnv() {
  const merged = {};
  const candidates = [
    path.join(__dirname, '..', '..', '.env'),
    path.join(__dirname, '..', '.env'),
    path.join(__dirname, '.env'),
    path.join(__dirname, '.env.local'),
    path.join(__dirname, '.env.production'),
    MONITOR_ENV_PATH,
  ];
  for (const p of candidates) {
    Object.assign(merged, parseSimpleEnvFile(p));
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string' && v.trim()) {
      merged[k] = v.trim();
    }
  }
  return merged;
}

// Memory-only cache of the active /management session cookie on this HoloBox (never written to disk
// or returned to clients; only usable by requests already authorized via KIOSK_MONITOR_TOKEN).
let cachedManagementSessionCookie = '';
let cachedManagementHost = '';
let cachedManagementUserAgent = '';

function describeCookieKeys(cookieStr) {
  const keys = [];
  for (const part of String(cookieStr || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    if (k && !keys.includes(k)) keys.push(k);
  }
  return keys.join(',') || 'none';
}

function extractCsrfTokenFromHtml(html) {
  const raw = String(html || '');
  if (!raw) return '';
  const metaRe = /<meta\b([^>]*)>/gi;
  let mm;
  while ((mm = metaRe.exec(raw)) !== null) {
    const name = extractHtmlAttribute(mm[1], 'name').toLowerCase();
    if (name === 'csrf-token' || name === 'xsrf-token' || name === '_csrf') {
      const val = extractHtmlAttribute(mm[1], 'content');
      if (val && !val.includes('${') && !val.includes('{{')) return val;
    }
  }
  return '';
}

function readBharatHeritageSiteCredentials() {
  let fileConfig = {};
  const cfgPath = process.env.SERVER_CONFIG_PATH || path.join(__dirname, 'server-config.json');
  try {
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (parsed && typeof parsed === 'object') fileConfig = parsed;
    }
  } catch {
    // Optional server-config.json
  }
  const username = String(process.env.SITE_USERNAME || fileConfig.SITE_USERNAME || '').trim();
  const password = String(process.env.SITE_PASSWORD || fileConfig.SITE_PASSWORD || '');
  return { username, password };
}

function detectImageContentTypeFromHeader(headerBytes, fallbackContentType = 'image/png') {
  const h = Buffer.isBuffer(headerBytes) ? headerBytes : Buffer.alloc(0);
  if (h.length >= 8 && h.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return 'image/png';
  }
  if (h.length >= 3 && h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    h.length >= 12 &&
    h.subarray(0, 4).toString('ascii') === 'RIFF' &&
    h.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  const fb = String(fallbackContentType || '').split(';')[0].trim().toLowerCase();
  if (fb === 'image/png' || fb === 'image/jpeg' || fb === 'image/webp') return fb;
  return 'image/png';
}

function collectLocalSourceFiles() {
  const skipDirs = new Set([
    'node_modules',
    '.git',
    '.backups',
    'bharat-heritage-live-theme',
    'temple-ui-backups',
    'logs',
    'videos',
    'uploads',
    'media',
  ]);
  const files = [];

  function walk(dir, depth) {
    if (depth > 5) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!skipDirs.has(ent.name) && !ent.name.startsWith('.')) {
          walk(full, depth + 1);
        }
      } else if (ent.isFile()) {
        if (ent.name === 'kiosk-monitor-plugin.js' || ent.name === 'monitor.html') continue;
        if (!/\.(js|mjs|cjs|html|htm|jsx|ts|tsx)$/i.test(ent.name)) continue;
        try {
          const stat = fs.statSync(full);
          if (stat.size > 0 && stat.size <= 2 * 1024 * 1024) {
            files.push(full);
          }
        } catch {
          // Ignore stat failures
        }
      }
    }
  }

  walk(__dirname, 0);
  return files;
}

function classifyAvatarFieldName(rawName, contextHint = '') {
  const name = String(rawName || '').trim();
  if (!name) return null;
  const lower = name.toLowerCase();
  const hint = `${lower} ${String(contextHint || '').toLowerCase()}`;

  if (/listen|idle|standby|wait/.test(lower)) return 'listeningVideo';
  if (/speak|talk|reply|voice[_-]?video/.test(lower)) return 'speakingVideo';
  if (/intro|welcome|opening/.test(lower)) return 'introVideo';
  if (/image|photo|portrait|thumb|avatar[_-]?img|picture|poster|static/.test(lower)) return 'staticImage';
  if (/prompt|instruction|persona|system/.test(lower)) return 'systemPrompt';
  if (/desc|bio|summary|wisdom|about/.test(lower)) return 'description';
  if (/^(?:avatar[_-]?name|display[_-]?name|name|title)$/.test(lower)) return 'name';

  if (/listening video/.test(hint)) return 'listeningVideo';
  if (/speaking video/.test(hint)) return 'speakingVideo';
  if (/introductory video|intro video/.test(hint)) return 'introVideo';
  if (/static image/.test(hint)) return 'staticImage';
  if (/system prompt/.test(hint)) return 'systemPrompt';
  if (/description/.test(hint)) return 'description';
  if (/avatar name/.test(hint)) return 'name';
  return null;
}

function decodeBasicHtmlEntities(text) {
  return String(text || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number(code);
      return Number.isFinite(n) ? String.fromCharCode(n) : '';
    });
}

function stripHtmlTags(html) {
  return decodeBasicHtmlEntities(
    String(html || '')
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function extractHtmlAttribute(tagStr, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = re.exec(String(tagStr || ''));
  if (!m) return '';
  return decodeBasicHtmlEntities(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3] || '').trim();
}

function resolveRelativePath(rawTarget, basePath = '/management/avatars') {
  const clean = String(rawTarget || '').trim();
  if (!clean) return '';
  if (clean.includes('${') || clean.includes('{{')) return '';
  try {
    const resolved = new URL(clean, `https://127.0.0.1${basePath}`);
    return `${resolved.pathname}${resolved.search}`;
  } catch {
    return clean.startsWith('/') ? clean : '';
  }
}

function parseCreateAvatarFormFromHtml(html, basePath = '/management/avatars') {
  const raw = String(html || '');
  if (!raw) return null;

  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let match;
  let best = null;

  while ((match = formRe.exec(raw)) !== null) {
    const openAttrs = match[1] || '';
    const inner = match[2] || '';
    const aroundStart = Math.max(0, match.index - 500);
    const aroundPrefix = raw.slice(aroundStart, match.index);
    const fullContext = `${aroundPrefix}\n${openAttrs}\n${inner}`;

    let score = 0;
    if (/create a new avatar/i.test(fullContext)) score += 6;
    if (/e\.g\.\s*Valmiki/i.test(fullContext)) score += 5;
    if (/multipart\/form-data/i.test(openAttrs)) score += 4;
    if (/listening video/i.test(fullContext)) score += 3;
    if (/speaking video/i.test(fullContext)) score += 3;
    if (/system prompt/i.test(fullContext)) score += 2;
    if (/static image/i.test(fullContext)) score += 2;
    if (/type\s*=\s*["']?file["']?/i.test(inner)) score += 2;

    if (score < 4) continue;

    // Build label map for <label for="id">...</label>
    const labelsByFor = {};
    const labelRe = /<label\b([^>]*)>([\s\S]*?)<\/label>/gi;
    let lm;
    while ((lm = labelRe.exec(inner)) !== null) {
      const forId = extractHtmlAttribute(lm[1], 'for');
      if (forId) {
        labelsByFor[forId] = stripHtmlTags(lm[2]);
      }
    }

    const fields = {};
    const hiddenFields = [];
    const controlRe = /<(input|textarea|select)\b([^>]*)>/gi;
    let cm;
    while ((cm = controlRe.exec(inner)) !== null) {
      const attrs = cm[2] || '';
      const fieldName = extractHtmlAttribute(attrs, 'name');
      if (!fieldName || !/^[a-zA-Z0-9_.-]{1,64}$/.test(fieldName)) continue;

      const inputType = extractHtmlAttribute(attrs, 'type').toLowerCase();
      if (inputType === 'hidden') {
        const val = extractHtmlAttribute(attrs, 'value');
        if (val && !val.includes('${') && !val.includes('{{')) {
          hiddenFields.push({ name: fieldName, value: val });
        }
        continue;
      }
      if (inputType === 'submit' || inputType === 'button' || inputType === 'reset') {
        continue;
      }

      const idAttr = extractHtmlAttribute(attrs, 'id');
      const placeholder = extractHtmlAttribute(attrs, 'placeholder');
      const nearbyBefore = stripHtmlTags(inner.slice(Math.max(0, cm.index - 280), cm.index));
      const hint = `${labelsByFor[idAttr] || ''} ${placeholder} ${nearbyBefore}`;
      const slot = classifyAvatarFieldName(fieldName, hint);
      if (slot && !fields[slot]) {
        fields[slot] = fieldName;
      }
    }

    const fieldCount = Object.keys(fields).length;
    const totalScore = score + fieldCount * 2;
    if (!best || totalScore > best.score) {
      const rawAction = extractHtmlAttribute(openAttrs, 'action');
      const action = rawAction ? resolveRelativePath(rawAction, basePath) : '';
      const method = (extractHtmlAttribute(openAttrs, 'method') || 'POST').toUpperCase();
      best = {
        score: totalScore,
        action,
        method,
        fields,
        hiddenFields,
      };
    }
  }

  return best;
}

function parseLoginFormFromHtml(html, basePath = '/management/login') {
  const raw = String(html || '');
  if (!raw) return null;

  let csrfMeta = '';
  const metaRe = /<meta\b([^>]*)>/gi;
  let mm;
  while ((mm = metaRe.exec(raw)) !== null) {
    const mName = extractHtmlAttribute(mm[1], 'name').toLowerCase();
    if (mName === 'csrf-token' || mName === 'xsrf-token' || mName === '_csrf') {
      const content = extractHtmlAttribute(mm[1], 'content');
      if (content && !content.includes('${') && !content.includes('{{')) {
        csrfMeta = content;
        break;
      }
    }
  }

  // Also scan inline scripts on the login page for fetch('/...', { method: 'POST' }) login endpoints
  const jsLoginPaths = [];
  const jsFetchRe = /fetch\s*\(\s*['"`](\/[^'"`\s]+)['"`]/gi;
  let jfm;
  while ((jfm = jsFetchRe.exec(raw)) !== null) {
    const p = jfm[1];
    if (/login|signin|sign-in|session|auth/i.test(p) && !jsLoginPaths.includes(p)) {
      jsLoginPaths.push(p);
    }
  }

  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let match;
  while ((match = formRe.exec(raw)) !== null) {
    const openAttrs = match[1] || '';
    const inner = match[2] || '';
    if (!/type\s*=\s*["']?password["']?/i.test(inner)) continue;

    let passwordField = 'password';
    let usernameField = '';
    const hiddenFields = [];

    const inputRe = /<input\b([^>]*)>/gi;
    let im;
    while ((im = inputRe.exec(inner)) !== null) {
      const attrs = im[1] || '';
      const name = extractHtmlAttribute(attrs, 'name') || extractHtmlAttribute(attrs, 'id');
      if (!name || !/^[a-zA-Z0-9_.-]{1,64}$/.test(name)) continue;
      const type = (extractHtmlAttribute(attrs, 'type') || 'text').toLowerCase();
      if (type === 'password') {
        passwordField = name;
      } else if (type === 'hidden') {
        const val = extractHtmlAttribute(attrs, 'value');
        if (val !== '' && !val.includes('${') && !val.includes('{{')) {
          hiddenFields.push({ name, value: val });
        }
      } else if (type === 'text' || type === 'email' || type === 'tel' || type === 'search') {
        if (!usernameField) usernameField = name;
      }
    }

    const rawAction = extractHtmlAttribute(openAttrs, 'action');
    const action = rawAction
      ? resolveRelativePath(rawAction, basePath)
      : resolveRelativePath(basePath, '/management/login');
    const enctype = extractHtmlAttribute(openAttrs, 'enctype').toLowerCase();
    return {
      action,
      enctype,
      passwordField,
      usernameField,
      hiddenFields,
      csrfMeta,
      jsLoginPaths,
    };
  }

  if (jsLoginPaths.length > 0) {
    return {
      action: jsLoginPaths[0],
      enctype: 'application/json',
      passwordField: 'password',
      usernameField: 'username',
      hiddenFields: [],
      csrfMeta,
      jsLoginPaths,
    };
  }

  return null;
}

function isLoginPageHtml(html) {
  const raw = String(html || '');
  if (!raw) return false;
  // Authenticated management pages often include logout links, New Avatar buttons, or API key inputs
  if (
    /Create a new avatar/i.test(raw) ||
    /required listening and speaking videos/i.test(raw) ||
    /\bNew Avatar\b/i.test(raw) ||
    /\/management\/logout\b/i.test(raw) ||
    /\b(?:Log\s*out|Sign\s*out)\b/i.test(raw)
  ) {
    return false;
  }
  const hasPasswordInput = /<input\b[^>]*type\s*=\s*["']?password["']?/i.test(raw);
  if (!hasPasswordInput) return false;
  return true;
}

function stripAvatarCreateFormFromHtml(html) {
  let cleaned = String(html || '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ');
  cleaned = cleaned.replace(/<form\b[^>]*>[\s\S]*?<\/form>/gi, (block) => {
    if (/create a new avatar|e\.g\.\s*valmiki|listening video|speaking video/i.test(block)) {
      return ' ';
    }
    return block;
  });
  return cleaned;
}

function extractAvatarsFromManagementHtml(html) {
  const cleaned = stripAvatarCreateFormFromHtml(html);
  const found = [];
  const seen = new Set();

  const addName = (rawName, id = '') => {
    const clean = stripHtmlTags(rawName).trim();
    if (!clean || clean.length < 2 || clean.length > 80) return;
    if (
      /^(?:avatars?|existing avatars?|manage avatars?|avatar management|management|new avatar|create a new avatar|modify|delete|edit|save|cancel|logout|sign out|back|home|settings|kiosk|hologram|bharat heritage live|static image|listening video|speaking video|introductory video|system prompt|description|status|actions?)$/i.test(
        clean
      )
    ) {
      return;
    }
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ ...(id ? { id } : {}), name: clean });
  };

  // Look for Bharat Heritage Live's exact <article class="avatar-card"> cards first
  const bhlCardRe = /<article\b[^>]*class\s*=\s*["'][^"']*\bavatar-card\b[^"']*["'][^>]*>([\s\S]{0,2000}?)<\/article>/gi;
  let bcm;
  while ((bcm = bhlCardRe.exec(cleaned)) !== null) {
    const block = bcm[1];
    const nameM = /<h2\b[^>]*>([\s\S]{1,120}?)<\/h2>/i.exec(block);
    const idM = /<input\b[^>]*name\s*=\s*["']avatar["'][^>]*value\s*=\s*["']([^"']+)["']/i.exec(block);
    const cardId = idM ? idM[1].trim() : '';
    if (cardId === 'all') continue;
    if (nameM) addName(nameM[1], cardId);
  }

  // Look for data-avatar-name="..." attributes
  if (found.length === 0) {
    const dataAttrRe = /data-(?:avatar|guide)-name\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
    let dm;
    while ((dm = dataAttrRe.exec(cleaned)) !== null) {
      addName(dm[1] || dm[2]);
    }
  }

  // Prefer distinct avatar links/forms (/management/avatars/<id>) so outer wrapper divs don't over-count
  if (found.length === 0) {
    const idRe = /\/management\/avatars\/([a-zA-Z0-9_-]{2,64})(?:\/(?:edit|modify|delete|update))?\b/gi;
    const seenIds = new Set();
    let im;
    while ((im = idRe.exec(cleaned)) !== null) {
      const id = im[1];
      if (!id || /^(?:new|create|add|upload|list|api)$/i.test(id) || seenIds.has(id.toLowerCase())) {
        continue;
      }
      seenIds.add(id.toLowerCase());
      const start = Math.max(0, im.index - 700);
      const end = Math.min(cleaned.length, im.index + 300);
      const snippet = cleaned.slice(start, end);
      const headings = Array.from(snippet.matchAll(/<(?:h[1-4]|strong|td)\b[^>]*>([\s\S]{1,120}?)<\/(?:h[1-4]|strong|td)>/gi));
      const nearest = headings.length > 0 ? headings[headings.length - 1][1] : id;
      addName(nearest, id);
    }
  }

  // Fallback: look for headings inside avatar cards / articles / list items near Modify/Delete
  if (found.length === 0) {
    const cardRe = /<(?:article|li|tr)\b[^>]*>([\s\S]{0,1600}?)<\/(?:article|li|tr)>/gi;
    let cm;
    while ((cm = cardRe.exec(cleaned)) !== null) {
      const block = cm[1];
      if (!/\/management\/avatars\/|modify|listening|speaking|system prompt/i.test(block)) continue;
      const headingM = /<(?:h[1-4]|strong|td)\b[^>]*>([\s\S]{1,120}?)<\/(?:h[1-4]|strong|td)>/i.exec(block);
      if (headingM) {
        const idM = /\/management\/avatars\/([a-zA-Z0-9_-]+)/.exec(block);
        addName(headingM[1], idM ? idM[1] : '');
      }
    }
  }

  // Last resort: simple h2/h3 headings on the management page
  if (found.length === 0) {
    const hRe = /<h[23]\b[^>]*>([\s\S]{1,100}?)<\/h[23]>/gi;
    let hm;
    while ((hm = hRe.exec(cleaned)) !== null) {
      addName(hm[1]);
    }
  }

  return found;
}

function htmlContainsAvatarName(html, avatarName) {
  const target = String(avatarName || '').trim().toLowerCase();
  if (!target) return false;
  const visibleText = stripHtmlTags(stripAvatarCreateFormFromHtml(html)).toLowerCase();
  if (visibleText.includes(target)) return true;
  const slug = target.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (slug.length >= 3 && String(html || '').toLowerCase().includes(`/avatars/${slug}`)) {
    return true;
  }
  return false;
}

function extractErrorFromManagementHtml(html) {
  const raw = String(html || '');
  if (!raw) return '';
  const patterns = [
    /<(?:div|p|span|section)\b[^>]*(?:role\s*=\s*["']alert["']|class\s*=\s*["'][^"']*(?:error|alert-danger|flash-error|notice-error|banner-error|is-error)[^"']*["'])[^>]*>([\s\S]{1,400}?)<\/(?:div|p|span|section)>/gi,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(raw)) !== null) {
      const text = stripHtmlTags(m[1]).trim();
      if (text && text.length >= 4 && !/^(?:ok|success|saved|created)\b/i.test(text)) {
        return text.slice(0, 260);
      }
    }
  }
  return '';
}

function mergeCookieHeaders(existingCookie, setCookieHeader) {
  const map = new Map();
  const addPair = (pairStr, isSetCookie = false) => {
    const trimmed = String(pairStr || '').trim();
    const eq = trimmed.indexOf('=');
    if (eq <= 0) return;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!key) return;
    if (isSetCookie && !val && map.has(key)) return;
    map.set(key, `${key}=${val}`);
  };

  if (existingCookie) {
    for (const part of String(existingCookie).split(';')) {
      addPair(part, false);
    }
  }
  if (setCookieHeader) {
    const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
    for (const line of list) {
      const rawLine = String(line || '');
      if (/\bmax-age\s*=\s*0\b/i.test(rawLine) || /\bexpires\s*=\s*[^;]*1970\b/i.test(rawLine)) {
        continue;
      }
      addPair(rawLine.split(';')[0], true);
    }
  }
  return Array.from(map.values()).join('; ');
}

function isAuthRedirectLocation(location) {
  const loc = String(location || '').trim();
  if (!loc) return false;
  try {
    const u = new URL(loc, 'https://127.0.0.1');
    return /\/login\b|\/signin\b|\/auth\b/i.test(u.pathname);
  } catch {
    return /\/login\b|\/signin\b/i.test(loc);
  }
}

function extractRedirectQueryError(location) {
  const loc = String(location || '').trim();
  if (!loc) return '';
  try {
    const u = new URL(loc, 'https://127.0.0.1');
    for (const key of ['error', 'err', 'errorMessage', 'failure', 'fail']) {
      const val = u.searchParams.get(key);
      if (val && val.trim()) return val.trim().slice(0, 260);
    }
    const status = (u.searchParams.get('status') || '').toLowerCase();
    if (status === 'error' || status === 'failed' || status === 'invalid') {
      return (u.searchParams.get('message') || u.searchParams.get('notice') || 'Avatar creation failed.').trim();
    }
  } catch {
    // Ignore parse failures
  }
  return '';
}

let cachedNativeAvatarApi = null;

function discoverNativeAvatarApi(forceRefresh = false) {
  if (cachedNativeAvatarApi && !forceRefresh) {
    return cachedNativeAvatarApi;
  }

  const fields = {
    name: 'name',
    description: 'description',
    systemPrompt: 'systemPrompt',
    staticImage: 'staticImage',
    introVideo: 'introVideo',
    listeningVideo: 'listeningVideo',
    speakingVideo: 'speakingVideo',
  };
  const discoveredFieldHits = {};
  const listPathCandidates = [];
  const createPathCandidates = [];
  const loginPathCandidates = [];
  const envUsernameKeys = [];
  const envPasswordKeys = [];
  const sourceFilesMatched = [];
  let discoveredLoginForm = null;
  let discoveredHiddenFields = [];

  const registerField = (slot, fieldName, priority = 1) => {
    if (!slot || !fieldName) return;
    if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(fieldName)) return;
    if (!discoveredFieldHits[slot] || priority > discoveredFieldHits[slot].priority) {
      discoveredFieldHits[slot] = { fieldName, priority };
      fields[slot] = fieldName;
    }
  };

  const pushUnique = (arr, val, front = false) => {
    const clean = String(val || '').trim();
    if (!clean || !clean.startsWith('/')) return;
    const idx = arr.indexOf(clean);
    if (idx !== -1) {
      if (front && idx > 0) {
        arr.splice(idx, 1);
        arr.unshift(clean);
      }
      return;
    }
    if (front) arr.unshift(clean);
    else arr.push(clean);
  };

  const files = collectLocalSourceFiles();
  for (const filePath of files) {
    let text = '';
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }

    const rel = path.relative(__dirname, filePath).replace(/\\/g, '/');
    const hasAvatarModalMarkers =
      /Create a new avatar/i.test(text) ||
      /e\.g\.\s*Valmiki/i.test(text) ||
      /required listening and speaking videos/i.test(text);
    const hasAvatarBackendMarkers =
      /\/(?:management\/)?(?:api\/)?avatars\b/i.test(text) ||
      /(?:listening[_-]?video|speaking[_-]?video|introductory[_-]?video|intro[_-]?video|static[_-]?image)/i.test(text);

    // Check login routes, login form, and env var names in server.js or login files
    if (rel === 'server.js' || /login|auth|management|session/i.test(rel)) {
      const loginRe = /['"`](\/(?:management\/)?(?:api\/)?(?:management\/)?(?:auth\/)?(?:login|signin|sign-in|session|authenticate))['"`]/g;
      let lm;
      while ((lm = loginRe.exec(text)) !== null) {
        pushUnique(loginPathCandidates, lm[1]);
      }
      const envUserRe = /process\.env\.([A-Z0-9_]*(?:USER|USERNAME|LOGIN|ADMIN|MGMT|MANAGEMENT)[A-Z0-9_]*)/g;
      let eum;
      while ((eum = envUserRe.exec(text)) !== null) {
        const key = eum[1];
        if (!/PASS|PWD|PIN|SECRET|TOKEN|HASH|SALT|COOKIE|SESSION|URL|PORT|HOST|DIR|PATH/i.test(key) && !envUsernameKeys.includes(key)) {
          envUsernameKeys.push(key);
        }
      }
      const envPassRe = /process\.env\.([A-Z0-9_]*(?:PASS|PWD|PIN|SECRET|ADMIN|MGMT|MANAGEMENT)[A-Z0-9_]*)/g;
      let epm;
      while ((epm = envPassRe.exec(text)) !== null) {
        const key = epm[1];
        if (!/USER|USERNAME|TOKEN|HASH|SALT|COOKIE|SESSION|URL|PORT|HOST|DIR|PATH/i.test(key) && !envPasswordKeys.includes(key)) {
          envPasswordKeys.push(key);
        }
      }
      if (!discoveredLoginForm) {
        const lf = parseLoginFormFromHtml(text);
        if (lf) {
          discoveredLoginForm = lf;
          if (lf.action) pushUnique(loginPathCandidates, lf.action, true);
        }
      }
    }

    if (!hasAvatarModalMarkers && !hasAvatarBackendMarkers) {
      continue;
    }

    sourceFilesMatched.push(rel);

    // 0. Parse actual <form> markup around "Create a new avatar" (highest priority!)
    if (hasAvatarModalMarkers) {
      const parsedForm = parseCreateAvatarFormFromHtml(text);
      if (parsedForm) {
        if (parsedForm.action) {
          pushUnique(createPathCandidates, parsedForm.action, true);
        }
        for (const [slot, fName] of Object.entries(parsedForm.fields)) {
          registerField(slot, fName, 7);
        }
        if (parsedForm.hiddenFields.length > 0 && discoveredHiddenFields.length === 0) {
          discoveredHiddenFields = parsedForm.hiddenFields;
        }
      }
    }

    // 1. Discover avatar routes (ignore our own /management/monitor/* routes)
    const routeRe = /['"`](\/(?:management\/)?(?:api\/)?(?:management\/)?avatars(?:\/[a-zA-Z0-9_:-]+)?)['"`]/g;
    let rm;
    while ((rm = routeRe.exec(text)) !== null) {
      const route = rm[1];
      if (route.startsWith('/management/monitor')) continue;
      if (route.includes(':')) continue;
      const windowSlice = text.slice(Math.max(0, rm.index - 180), Math.min(text.length, rm.index + 260));
      const isPostCtx =
        /method\s*[:=]\s*['"`]POST['"`]|\.post\s*\(|req\.method\s*===?\s*['"`]POST['"`]|action\s*=\s*['"`][^'"]*avatars/i.test(
          windowSlice
        );
      const isGetCtx =
        /method\s*[:=]\s*['"`]GET['"`]|\.get\s*\(|req\.method\s*===?\s*['"`]GET['"`]|fetch\s*\(\s*['"`]/i.test(
          windowSlice
        );

      if (route === '/management/avatars') {
        if (isPostCtx) {
          pushUnique(createPathCandidates, route);
        }
        continue;
      }

      if (isPostCtx) {
        pushUnique(createPathCandidates, route);
      }
      if (isGetCtx) {
        pushUnique(listPathCandidates, route);
      }
      pushUnique(createPathCandidates, route);
      if (!/\/(?:create|new|add|upload)$/i.test(route)) {
        pushUnique(listPathCandidates, route);
      }
    }

    // 2. Discover login routes
    const loginRe = /['"`](\/(?:management\/)?(?:api\/)?(?:management\/)?(?:auth\/)?(?:login|signin|sign-in|session|authenticate))['"`]/g;
    let lm;
    while ((lm = loginRe.exec(text)) !== null) {
      pushUnique(loginPathCandidates, lm[1]);
    }

    // 3. Discover FormData.append('fieldName', ...) calls
    const formDataRe = /\.(?:append|set)\s*\(\s*['"`]([a-zA-Z0-9_.-]+)['"`]\s*,/g;
    let fm;
    while ((fm = formDataRe.exec(text)) !== null) {
      const ctx = text.slice(Math.max(0, fm.index - 80), Math.min(text.length, fm.index + 120));
      const slot = classifyAvatarFieldName(fm[1], ctx);
      if (slot) registerField(slot, fm[1], hasAvatarModalMarkers ? 5 : 3);
    }

    // 4. Discover HTML <input name="..."> and <textarea name="..."> inside the avatar modal
    if (hasAvatarModalMarkers) {
      const inputRe = /<(?:input|textarea)\b[^>]*\bname\s*=\s*['"`]([a-zA-Z0-9_.-]+)['"`][^>]*>/gi;
      let im;
      while ((im = inputRe.exec(text)) !== null) {
        const ctx = text.slice(Math.max(0, im.index - 180), Math.min(text.length, im.index + 180));
        const slot = classifyAvatarFieldName(im[1], ctx);
        if (slot) registerField(slot, im[1], 4);
      }
    }

    // 5. Discover backend multipart field names: multer, fields.get('...'), req.files['...'], parts['...']
    const multerRe = /\{\s*name\s*:\s*['"`]([a-zA-Z0-9_.-]+)['"`]\s*(?:,\s*maxCount\s*:|\})/g;
    let mm;
    while ((mm = multerRe.exec(text)) !== null) {
      const slot = classifyAvatarFieldName(mm[1]);
      if (slot) registerField(slot, mm[1], 5);
    }

    const reqFieldRe =
      /\b(?:req\.files|req\.body|files|fields|formFields|uploadedFiles|parts|uploads)\s*(?:\[['"`]([a-zA-Z0-9_.-]+)['"`]\]|\.get\s*\(\s*['"`]([a-zA-Z0-9_.-]+)['"`]\s*\)|\.([a-zA-Z0-9_]+))/g;
    let rfm;
    while ((rfm = reqFieldRe.exec(text)) !== null) {
      const candidate = rfm[1] || rfm[2] || rfm[3];
      const slot = classifyAvatarFieldName(candidate);
      if (slot) registerField(slot, candidate, 3);
    }
  }

  // Apply explicit .monitor.env overrides if configured
  const envCreatePath = getMonitorSetting('NATIVE_AVATAR_CREATE_PATH');
  const envListPath = getMonitorSetting('NATIVE_AVATAR_LIST_PATH');
  const envLoginPath = getMonitorSetting('NATIVE_AVATAR_LOGIN_PATH');
  const envFieldsRaw = getMonitorSetting('NATIVE_AVATAR_FIELDS_JSON');
  if (envFieldsRaw) {
    try {
      const parsedFields = JSON.parse(envFieldsRaw);
      if (parsedFields && typeof parsedFields === 'object') {
        for (const key of Object.keys(fields)) {
          if (typeof parsedFields[key] === 'string' && parsedFields[key].trim()) {
            fields[key] = parsedFields[key].trim();
          }
        }
      }
    } catch {
      // Ignore invalid override JSON
    }
  }

  const defaultCreatePaths = [
    '/management/avatars',
    '/management/avatars/create',
    '/management/api/avatars',
    '/api/management/avatars',
    '/api/avatars',
  ];
  const defaultListPaths = ['/management/api/avatars', '/api/management/avatars', '/api/avatars'];
  const defaultLoginPaths = ['/management/login', '/management/api/login', '/api/management/login', '/api/login'];

  const createPaths = [
    ...(envCreatePath ? [envCreatePath] : []),
    ...createPathCandidates,
    ...defaultCreatePaths,
  ].filter((v, i, a) => v && a.indexOf(v) === i);

  const listPaths = [
    ...(envListPath ? [envListPath] : []),
    ...listPathCandidates,
    ...defaultListPaths,
  ].filter((v, i, a) => v && a.indexOf(v) === i);

  const loginPaths = [
    ...(envLoginPath ? [envLoginPath] : []),
    ...loginPathCandidates,
    ...defaultLoginPaths,
  ].filter((v, i, a) => v && a.indexOf(v) === i);

  cachedNativeAvatarApi = {
    createPath: createPaths[0],
    listPath: listPaths[0],
    loginPath: loginPaths[0],
    createPaths,
    listPaths,
    loginPaths,
    fields,
    hiddenFields: discoveredHiddenFields,
    loginForm: discoveredLoginForm,
    envUsernameKeys,
    envPasswordKeys,
    sourceFilesMatched,
  };
  return cachedNativeAvatarApi;
}

function getLocalServerPort(serverRef) {
  try {
    const addr = serverRef && typeof serverRef.address === 'function' ? serverRef.address() : null;
    if (addr && typeof addr === 'object' && typeof addr.port === 'number' && addr.port > 0) {
      return addr.port;
    }
  } catch {
    // Fallback below
  }
  const envPort = parseInt(process.env.HTTPS_PORT || process.env.PORT || '8443', 10);
  return Number.isFinite(envPort) && envPort > 0 ? envPort : 8443;
}

function localHttpsRequest({ port, useHttp = false, method = 'GET', reqPath, headers = {}, body = null, timeoutMs = 120000 }) {
  return new Promise((resolve, reject) => {
    const mod = useHttp ? http : https;
    const reqOpts = {
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: {
        Host: `127.0.0.1:${port}`,
        ...headers,
      },
      timeout: timeoutMs,
      ...(useHttp ? {} : { rejectUnauthorized: false }),
    };

    const req = mod.request(reqOpts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const rawText = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(rawText);
        } catch {
          json = null;
        }
        resolve({
          statusCode: res.statusCode || 0,
          headers: res.headers || {},
          rawText,
          json,
        });
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error(`Local HoloBox request timed out (${method} ${reqPath})`));
    });
    req.on('error', (err) => reject(err));

    if (body !== null && body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function extractCookieHeaderFromSetCookie(setCookieHeader) {
  return mergeCookieHeaders('', setCookieHeader);
}

function extractAvatarArray(json) {
  if (Array.isArray(json)) return json;
  if (!json || typeof json !== 'object') return null;
  if (Array.isArray(json.avatars)) return json.avatars;
  if (Array.isArray(json.guides)) return json.guides;
  if (Array.isArray(json.items)) return json.items;
  if (Array.isArray(json.data)) return json.data;
  if (json.data && typeof json.data === 'object' && Array.isArray(json.data.avatars)) {
    return json.data.avatars;
  }
  return null;
}

function extractVisibleTextDiff(baseHtml, postHtml, secretToRedact = '') {
  const toSegments = (html) =>
    String(html || '')
      .replace(/<script\b[\s\S]*?<\/script>/gi, '\n')
      .replace(/<style\b[\s\S]*?<\/style>/gi, '\n')
      .replace(/<\/?(?:p|div|span|li|h[1-6]|label|section|article|aside|header|footer|br|tr|td|th|strong|em|small)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .split(/\r?\n/)
      .map((s) => decodeBasicHtmlEntities(s).replace(/\s+/g, ' ').trim())
      .filter((s) => s.length >= 3);

  const baseSet = new Set(toSegments(baseHtml));
  const added = [];
  for (const seg of toSegments(postHtml)) {
    if (!baseSet.has(seg) && !added.includes(seg)) {
      let clean = seg;
      if (secretToRedact && secretToRedact.length >= 2) {
        clean = clean.split(secretToRedact).join('[redacted]');
      }
      added.push(clean);
      if (added.length >= 2) break;
    }
  }
  return added.join(' | ').slice(0, 160);
}

async function tryNativeManagementLogin({ port, useHttp, discovered, loginPaths, username, password, incomingHost = '' }) {
  const localEnv = readLocalAppEnv();
  const discoveredUserKeys = Array.isArray(discovered && discovered.envUsernameKeys)
    ? discovered.envUsernameKeys
    : [];
  const discoveredPassKeys = Array.isArray(discovered && discovered.envPasswordKeys)
    ? discovered.envPasswordKeys
    : [];

  const candidateUserKeys = [
    ...discoveredUserKeys,
    'MANAGEMENT_USERNAME',
    'MANAGEMENT_USER',
    'ADMIN_USERNAME',
    'ADMIN_USER',
    'MGMT_USERNAME',
    'MGMT_USER',
    'AUTH_USERNAME',
    'AUTH_USER',
    'LOGIN_USERNAME',
    'LOGIN_USER',
    'DASHBOARD_USERNAME',
    'DASHBOARD_USER',
    'PANEL_USERNAME',
    'PANEL_USER',
    'HOLOGRAM_ADMIN_USER',
    'HOLOGRAM_ADMIN_USERNAME',
  ].filter((v, i, a) => v && a.indexOf(v) === i);

  const candidatePassKeys = [
    ...discoveredPassKeys,
    'MANAGEMENT_PASSWORD',
    'MANAGEMENT_PASS',
    'ADMIN_PASSWORD',
    'ADMIN_PASS',
    'MGMT_PASSWORD',
    'MGMT_PASS',
    'AUTH_PASSWORD',
    'AUTH_PASS',
    'LOGIN_PASSWORD',
    'LOGIN_PASS',
    'DASHBOARD_PASSWORD',
    'DASHBOARD_PASS',
    'MANAGEMENT_PIN',
    'ADMIN_PIN',
    'PANEL_PASSWORD',
    'PANEL_PASS',
    'ACCESS_PASSWORD',
    'HOLOGRAM_ADMIN_PASSWORD',
  ].filter((v, i, a) => v && a.indexOf(v) === i);

  const matchedUserEnvKeys = candidateUserKeys.filter((k) => Boolean(localEnv[k]));
  const matchedPassEnvKeys = candidatePassKeys.filter((k) => Boolean(localEnv[k]));

  const rawSuppliedPass = String(password || '');
  const trimmedSuppliedPass = rawSuppliedPass.trim();
  const suppliedUser = String(username || '').trim();

  const envUsers = matchedUserEnvKeys.map((k) => String(localEnv[k]).trim()).filter((v, i, a) => v && a.indexOf(v) === i);
  const envPasses = matchedPassEnvKeys.map((k) => String(localEnv[k])).filter((v, i, a) => v && a.indexOf(v) === i);

  const credentialPairs = [];
  const seenCreds = new Set();
  const addCredPair = (u, p, source) => {
    if (!p) return;
    const key = `${u}\u0000${p}`;
    if (seenCreds.has(key)) return;
    seenCreds.add(key);
    credentialPairs.push({ user: u, pass: p, source });
  };

  if (rawSuppliedPass) {
    const baseUser = suppliedUser || envUsers[0] || '';
    addCredPair(baseUser, rawSuppliedPass, 'input');
    if (trimmedSuppliedPass && trimmedSuppliedPass !== rawSuppliedPass) {
      addCredPair(baseUser, trimmedSuppliedPass, 'input-trim');
    }
    // Also try standard case variant of username (e.g. "vedavyasa" <-> "Vedavyasa") once if needed
    if (baseUser && /^[a-zA-Z]/.test(baseUser)) {
      const capUser = baseUser.charAt(0).toUpperCase() + baseUser.slice(1);
      if (capUser !== baseUser) addCredPair(capUser, trimmedSuppliedPass || rawSuppliedPass, 'input-case');
      const lowUser = baseUser.toLowerCase();
      if (lowUser !== baseUser) addCredPair(lowUser, trimmedSuppliedPass || rawSuppliedPass, 'input-case');
    }
  }
  for (const ep of envPasses.slice(0, 2)) {
    if (envUsers.length > 0) {
      for (const eu of envUsers.slice(0, 2)) {
        addCredPair(eu, ep, 'env');
      }
    } else {
      addCredPair(suppliedUser || 'admin', ep, 'env');
      if (suppliedUser) addCredPair('', ep, 'env');
    }
  }

  const diagnostics = [];
  if (credentialPairs.length === 0) {
    return { ok: false, cookie: '', authHeader: '', serverError: '', diagnostics };
  }

  if (rawSuppliedPass) {
    diagnostics.push(`sent(u=${suppliedUser || 'none'},pLen=${rawSuppliedPass.length})`);
  }
  if (matchedUserEnvKeys.length > 0 || matchedPassEnvKeys.length > 0) {
    diagnostics.push(`envKeys(${[...matchedUserEnvKeys, ...matchedPassEnvKeys].slice(0, 4).join(',')})`);
  }

  const effectiveUsername = credentialPairs[0].user;
  const effectivePassword = credentialPairs[0].pass;

  const scheme = useHttp ? 'http' : 'https';
  const cleanIncomingHost = String(incomingHost || '').split(',')[0].trim();

  // Step 1: Probe GET /management/avatars to see where unauthenticated requests actually redirect
  // (or whether HTTP Basic Auth is requested!)
  let redirectLoginPath = '';
  let wantsBasicAuth = false;
  try {
    const probeResp = await localHttpsRequest({
      port,
      useHttp,
      method: 'GET',
      reqPath: '/management/avatars',
      headers: { Accept: 'text/html,application/xhtml+xml,*/*' },
      timeoutMs: 8000,
    });
    const wwwAuth = String(probeResp.headers['www-authenticate'] || '');
    if (probeResp.statusCode === 401 && /basic/i.test(wwwAuth)) {
      wantsBasicAuth = true;
    }
    if (probeResp.statusCode >= 300 && probeResp.statusCode < 400 && probeResp.headers.location) {
      redirectLoginPath = resolveRelativePath(probeResp.headers.location, '/management/avatars');
      diagnostics.push(`avatars->${probeResp.statusCode}:${redirectLoginPath || probeResp.headers.location}`);
    } else if (probeResp.statusCode === 200 && isLoginPageHtml(probeResp.rawText)) {
      redirectLoginPath = '/management/avatars';
      diagnostics.push('avatars->200:loginHtml');
    } else {
      diagnostics.push(`avatars->${probeResp.statusCode}`);
    }
  } catch (err) {
    diagnostics.push(`avatars->err:${err instanceof Error ? err.message : 'net'}`);
  }

  // If HTTP Basic Auth is advertised, test it immediately
  if (wantsBasicAuth && effectiveUsername) {
    const basicHeader = `Basic ${Buffer.from(`${effectiveUsername}:${effectivePassword}`).toString('base64')}`;
    const basicCheck = await fetchLiveManagementAvatarsHtml({
      port,
      useHttp,
      cookieHeader: '',
      nativeAuthHeader: basicHeader,
    });
    if (basicCheck.ok) {
      return { ok: true, cookie: '', authHeader: basicHeader, serverError: '', diagnostics };
    }
    diagnostics.push(`basicAuth->${basicCheck.statusCode || 0}`);
  }

  // Step 2: Inspect the REAL live login page HTML to capture pre-login cookie, CSRF fields, action, & exact input names
  const loginPageCandidates = [
    ...(redirectLoginPath ? [redirectLoginPath, redirectLoginPath.split('?')[0]] : []),
    '/management/login',
    '/management',
    '/login',
    ...(loginPaths || []),
  ].filter((v, i, a) => v && !/\/api\//i.test(v) && a.indexOf(v) === i);

  let liveLoginForm = (discovered && discovered.loginForm) || null;
  let liveLoginPagePath = '';
  let liveLoginRawHtml = '';
  let preLoginCookie = '';
  const externalJsLoginPaths = [];

  for (const candidateLoginPage of loginPageCandidates) {
    try {
      const pageResp = await localHttpsRequest({
        port,
        useHttp,
        method: 'GET',
        reqPath: candidateLoginPage,
        headers: { Accept: 'text/html,application/xhtml+xml,*/*' },
        timeoutMs: 8000,
      });
      if (pageResp.headers['set-cookie']) {
        preLoginCookie = mergeCookieHeaders(preLoginCookie, pageResp.headers['set-cookie']);
      }
      if (pageResp.statusCode >= 200 && pageResp.statusCode < 300 && pageResp.rawText) {
        const parsed = parseLoginFormFromHtml(pageResp.rawText, candidateLoginPage.split('?')[0]);
        if (parsed) {
          liveLoginForm = parsed;
          liveLoginPagePath = candidateLoginPage.split('?')[0];
          liveLoginRawHtml = pageResp.rawText;
          diagnostics.push(
            `loginPage:${liveLoginPagePath}(action=${parsed.action || 'none'},u=${parsed.usernameField || 'none'},p=${parsed.passwordField},hidden=${parsed.hiddenFields.map((h) => h.name).join(',') || 'none'})`
          );

          // Also scan external <script src="/..."> tags on the login page for JS fetch() login endpoints
          const scriptSrcRe = /<script\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
          let sm;
          let scriptsScanned = 0;
          while ((sm = scriptSrcRe.exec(pageResp.rawText)) !== null && scriptsScanned < 4) {
            const srcPath = resolveRelativePath(sm[1] || sm[2], liveLoginPagePath);
            if (!srcPath || !srcPath.startsWith('/') || srcPath.startsWith('/theme/')) continue;
            scriptsScanned += 1;
            try {
              const jsResp = await localHttpsRequest({
                port,
                useHttp,
                method: 'GET',
                reqPath: srcPath,
                headers: { Accept: 'application/javascript,*/*' },
                timeoutMs: 5000,
              });
              if (jsResp.statusCode === 200 && jsResp.rawText) {
                const fetchRe = /fetch\s*\(\s*['"`](\/[^'"`\s]+)['"`]/gi;
                let fm;
                while ((fm = fetchRe.exec(jsResp.rawText)) !== null) {
                  if (/login|signin|sign-in|session|auth/i.test(fm[1]) && !externalJsLoginPaths.includes(fm[1])) {
                    externalJsLoginPaths.push(fm[1]);
                  }
                }
              }
            } catch {
              // Ignore script fetch errors
            }
          }
          break;
        }
      }
    } catch {
      // Continue
    }
  }

  const targetPaths = [
    ...(liveLoginForm && liveLoginForm.action ? [liveLoginForm.action] : []),
    ...externalJsLoginPaths,
    ...((liveLoginForm && liveLoginForm.jsLoginPaths) || []),
    ...(liveLoginPagePath ? [liveLoginPagePath] : []),
    ...(redirectLoginPath ? [redirectLoginPath, redirectLoginPath.split('?')[0]] : []),
    ...(loginPaths || []),
    '/management/login',
    '/management/api/login',
    '/management/auth/login',
    '/management/session',
    '/api/management/login',
    '/api/auth/login',
    '/api/login',
  ].filter((v, i, a) => v && a.indexOf(v) === i);

  const hiddenEntries = (liveLoginForm && liveLoginForm.hiddenFields) || [];
  const passFieldName = (liveLoginForm && liveLoginForm.passwordField) || 'password';
  const userFieldName = (liveLoginForm && liveLoginForm.usernameField) || '';
  const csrfTokenVal =
    (liveLoginForm && liveLoginForm.csrfMeta) ||
    (hiddenEntries.find((h) => /csrf|xsrf|token/i.test(h.name)) || {}).value ||
    '';

  const buildFormBody = (obj) => {
    const params = new URLSearchParams();
    for (const h of hiddenEntries) {
      params.append(h.name, h.value);
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k && v !== undefined && v !== null) params.set(k, String(v));
    }
    return params.toString();
  };

  const buildMultipartBody = (obj) => {
    const boundary = `----HHHLogin${crypto.randomBytes(8).toString('hex')}`;
    const chunks = [];
    for (const h of hiddenEntries) {
      chunks.push(`--${boundary}\r\nContent-Disposition: form-data; name="${h.name}"\r\n\r\n${h.value}\r\n`);
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k && v !== undefined && v !== null) {
        chunks.push(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${String(v)}\r\n`);
      }
    }
    chunks.push(`--${boundary}--\r\n`);
    return {
      contentType: `multipart/form-data; boundary=${boundary}`,
      body: chunks.join(''),
    };
  };

  const userKey = userFieldName || 'username';
  const buildPayloadsForCred = (credUser, credPass, credSource) => {
    const list = [];
    const seen = new Set();
    const push = (label, contentType, body, hostOverride = '') => {
      const sig = `${hostOverride}|${contentType}|${body}`;
      if (seen.has(sig)) return;
      seen.add(sig);
      const srcTag = credSource && credSource !== 'input' ? `${credSource}:` : '';
      list.push({ label: `${srcTag}${label}`, contentType, body, hostOverride });
    };

    if (credUser) {
      const formPrimary = buildFormBody({ [userKey]: credUser, [passFieldName]: credPass });
      const jsonPrimary = JSON.stringify({
        ...Object.fromEntries(hiddenEntries.map((h) => [h.name, h.value])),
        [userKey]: credUser,
        [passFieldName]: credPass,
      });
      const mpPrimary = buildMultipartBody({ [userKey]: credUser, [passFieldName]: credPass });

      if (liveLoginForm && liveLoginForm.enctype && liveLoginForm.enctype.includes('multipart')) {
        push(`mp(${userKey},${passFieldName})`, mpPrimary.contentType, mpPrimary.body);
      }
      push(`form(${userKey},${passFieldName})`, 'application/x-www-form-urlencoded', formPrimary);
      if (cleanIncomingHost && cleanIncomingHost !== `127.0.0.1:${port}`) {
        push(`form-host(${userKey},${passFieldName})`, 'application/x-www-form-urlencoded', formPrimary, cleanIncomingHost);
      }
      push(`json(${userKey},${passFieldName})`, 'application/json', jsonPrimary);
      push(`mp(${userKey},${passFieldName})`, mpPrimary.contentType, mpPrimary.body);

      if (userKey !== 'username' || passFieldName !== 'password') {
        push(
          'form(username,password)',
          'application/x-www-form-urlencoded',
          buildFormBody({ username: credUser, password: credPass })
        );
        push(
          'json(username,password)',
          'application/json',
          JSON.stringify({ username: credUser, password: credPass })
        );
      }
    }

    push(
      `form(${passFieldName})`,
      'application/x-www-form-urlencoded',
      buildFormBody({ [passFieldName]: credPass })
    );
    push(
      `json(${passFieldName})`,
      'application/json',
      JSON.stringify({ [passFieldName]: credPass })
    );
    return list;
  };

  const isExplicitBadCredsMessage = (msg) =>
    /username or password is incorrect|incorrect username or password|invalid credentials|invalid username|invalid password|wrong password|authentication failed/i.test(
      String(msg || '')
    );

  let serverError = '';

  for (const cred of credentialPairs) {
    const payloads = buildPayloadsForCred(cred.user, cred.pass, cred.source);
    let credExplicitlyRejectedOnPrimary = false;

    for (const loginPath of targetPaths) {
      if (credExplicitlyRejectedOnPrimary) break;
      let stopPath = false;
      for (const attempt of payloads) {
        if (stopPath) break;
        const effectiveHost = attempt.hostOverride || `127.0.0.1:${port}`;
        const effectiveOriginScheme = attempt.hostOverride ? 'https' : scheme;
        try {
          const resp = await localHttpsRequest({
            port,
            useHttp,
            method: 'POST',
            reqPath: loginPath,
            headers: {
              Host: effectiveHost,
              'Content-Type': attempt.contentType,
              'Content-Length': String(Buffer.byteLength(attempt.body)),
              Accept: 'text/html,application/json,*/*',
              Origin: `${effectiveOriginScheme}://${effectiveHost}`,
              Referer: `${effectiveOriginScheme}://${effectiveHost}${liveLoginPagePath || loginPath}`,
              ...(attempt.hostOverride
                ? { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': effectiveHost }
                : {}),
              ...(preLoginCookie ? { Cookie: preLoginCookie } : {}),
              ...(csrfTokenVal ? { 'X-CSRF-Token': csrfTokenVal, 'X-XSRF-Token': csrfTokenVal } : {}),
            },
            body: attempt.body,
            timeoutMs: 10000,
          });

          const loc = String(resp.headers.location || '');
          const hasSetCookie = Boolean(resp.headers['set-cookie']);
          const sameAsGet =
            resp.statusCode === 200 &&
            liveLoginRawHtml &&
            resp.rawText &&
            resp.rawText.trim() === liveLoginRawHtml.trim();

          let respMsg = '';
          if (resp.json && typeof resp.json === 'object') {
            respMsg = String(resp.json.error || resp.json.message || '').trim().slice(0, 140);
          } else if (resp.rawText && !sameAsGet) {
            respMsg =
              extractErrorFromManagementHtml(resp.rawText) ||
              (liveLoginRawHtml ? extractVisibleTextDiff(liveLoginRawHtml, resp.rawText, cred.pass) : '');
          }
          if (respMsg && !serverError) {
            serverError = respMsg;
          }

          if (diagnostics.length < 16) {
            diagnostics.push(
              `POST ${loginPath}[${attempt.label}]->${resp.statusCode}${loc ? `->${loc}` : ''}${hasSetCookie ? '+cookie' : ''}${sameAsGet ? '=sameHtml' : ''}${respMsg ? `(${respMsg.slice(0, 80)})` : ''}`
            );
          }

          if (resp.statusCode === 404 || resp.statusCode === 405) {
            stopPath = true;
            continue;
          }

          if (sameAsGet && !hasSetCookie && (!cleanIncomingHost || cleanIncomingHost === `127.0.0.1:${port}` || attempt.hostOverride)) {
            stopPath = true;
            continue;
          }

          // If the primary login endpoint explicitly parsed our username+password and rejected them,
          // stop retrying other encodings/routes for this same credential pair (avoids rate-limit lockouts!)
          if (
            !hasSetCookie &&
            cred.user &&
            isExplicitBadCredsMessage(respMsg) &&
            (loginPath === (liveLoginForm && liveLoginForm.action) || loginPath === liveLoginPagePath)
          ) {
            credExplicitlyRejectedOnPrimary = true;
            stopPath = true;
            continue;
          }

          if (resp.statusCode >= 200 && resp.statusCode < 400) {
            if (resp.statusCode >= 300 && (isAuthRedirectLocation(loc) || extractRedirectQueryError(loc))) {
              continue;
            }
            if (resp.statusCode === 200 && resp.json && (resp.json.ok === false || resp.json.error || resp.json.authenticated === false)) {
              continue;
            }
            if (resp.statusCode === 200 && isLoginPageHtml(resp.rawText)) {
              continue;
            }

            const candidateCookie = mergeCookieHeaders(preLoginCookie, resp.headers['set-cookie']);
            const jsonToken =
              resp.json && typeof resp.json === 'object'
                ? String(resp.json.token || resp.json.accessToken || resp.json.sessionToken || '').trim()
                : '';
            const candidateAuthHeader = jsonToken ? `Bearer ${jsonToken}` : '';

            if (candidateCookie || candidateAuthHeader) {
              const verifyAccess = await fetchLiveManagementAvatarsHtml({
                port,
                useHttp,
                cookieHeader: candidateCookie,
                nativeAuthHeader: candidateAuthHeader,
                incomingHost: attempt.hostOverride || cleanIncomingHost,
              });
              if (verifyAccess.ok) {
                return {
                  ok: true,
                  cookie: mergeCookieHeaders(candidateCookie, verifyAccess.setCookie),
                  authHeader: candidateAuthHeader,
                  serverError: '',
                  diagnostics,
                };
              }
              diagnostics.push(
                `verifyAfterLogin->${verifyAccess.statusCode || 0}${verifyAccess.location ? `->${verifyAccess.location}` : ''}${verifyAccess.reason ? `(${verifyAccess.reason})` : ''}`
              );
            }
          }
        } catch (err) {
          if (diagnostics.length < 16) {
            diagnostics.push(`POST ${loginPath}[${attempt.label}]->err:${err instanceof Error ? err.message : 'net'}`);
          }
        }
      }
    }
  }

  // Last resort: try HTTP Basic Auth even if WWW-Authenticate wasn't sent
  if (effectiveUsername && !wantsBasicAuth) {
    const basicHeader = `Basic ${Buffer.from(`${effectiveUsername}:${effectivePassword}`).toString('base64')}`;
    const basicCheck = await fetchLiveManagementAvatarsHtml({
      port,
      useHttp,
      cookieHeader: '',
      nativeAuthHeader: basicHeader,
      incomingHost: cleanIncomingHost,
    });
    if (basicCheck.ok) {
      return { ok: true, cookie: '', authHeader: basicHeader, serverError: '', diagnostics };
    }
  }

  return { ok: false, cookie: '', authHeader: '', serverError, diagnostics };
}

async function fetchLiveManagementAvatarsHtml({
  port,
  useHttp,
  cookieHeader,
  nativeAuthHeader,
  incomingHost = '',
  userAgent = '',
}) {
  let activeCookie = cookieHeader || '';
  let currentPath = '/management/avatars';
  const cleanHost = String(incomingHost || '').split(',')[0].trim();

  for (let hop = 0; hop < 3; hop += 1) {
    const headers = {
      Accept: 'text/html,application/xhtml+xml,*/*',
      ...(cleanHost && cleanHost !== `127.0.0.1:${port}`
        ? { Host: cleanHost, 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': cleanHost }
        : {}),
      ...(userAgent ? { 'User-Agent': userAgent } : {}),
    };
    if (activeCookie) headers.Cookie = activeCookie;
    if (nativeAuthHeader) headers.Authorization = nativeAuthHeader;

    try {
      const resp = await localHttpsRequest({
        port,
        useHttp,
        method: 'GET',
        reqPath: currentPath,
        headers,
        timeoutMs: 15000,
      });

      if (resp.headers['set-cookie']) {
        activeCookie = mergeCookieHeaders(activeCookie, resp.headers['set-cookie']);
      }

      if (resp.statusCode === 401 || resp.statusCode === 403) {
        return { ok: false, needsManagementLogin: true, statusCode: resp.statusCode, reason: `http${resp.statusCode}` };
      }
      if (resp.statusCode >= 300 && resp.statusCode < 400) {
        const location = String(resp.headers.location || '');
        if (isAuthRedirectLocation(location)) {
          return { ok: false, needsManagementLogin: true, statusCode: resp.statusCode, location, reason: 'authRedirect' };
        }
        const nextPath = resolveRelativePath(location, currentPath);
        if (nextPath && nextPath !== currentPath && hop < 2) {
          currentPath = nextPath;
          continue;
        }
        return { ok: false, needsManagementLogin: false, statusCode: resp.statusCode, location, reason: 'redirect' };
      }
      if (resp.statusCode >= 200 && resp.statusCode < 300 && resp.rawText) {
        if (isLoginPageHtml(resp.rawText)) {
          return { ok: false, needsManagementLogin: true, statusCode: 401, reason: 'loginHtml' };
        }
        const formInfo = parseCreateAvatarFormFromHtml(resp.rawText, currentPath);
        const csrfToken = extractCsrfTokenFromHtml(resp.rawText);
        const avatars = extractAvatarsFromManagementHtml(resp.rawText);
        return {
          ok: true,
          statusCode: resp.statusCode,
          html: resp.rawText,
          avatars,
          formInfo,
          csrfToken,
          setCookie: resp.headers['set-cookie'],
        };
      }
      return { ok: false, needsManagementLogin: false, statusCode: resp.statusCode, reason: `http${resp.statusCode || 0}` };
    } catch (err) {
      return {
        ok: false,
        needsManagementLogin: false,
        statusCode: 0,
        reason: 'netErr',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return { ok: false, needsManagementLogin: false, statusCode: 0, reason: 'tooManyRedirects' };
}

async function queryNativeAvatarsList({ port, useHttp, discovered, cookieHeader, nativeAuthHeader }) {
  const baseHeaders = { Accept: 'application/json' };
  if (cookieHeader) baseHeaders.Cookie = cookieHeader;
  if (nativeAuthHeader) baseHeaders.Authorization = nativeAuthHeader;

  let lastAuthError = false;
  let lastStatus = 0;

  for (const listPath of discovered.listPaths) {
    try {
      const resp = await localHttpsRequest({
        port,
        useHttp,
        method: 'GET',
        reqPath: listPath,
        headers: baseHeaders,
        timeoutMs: 15000,
      });
      lastStatus = resp.statusCode;
      if (resp.statusCode === 401 || resp.statusCode === 403) {
        lastAuthError = true;
        continue;
      }
      if (resp.statusCode >= 300 && resp.statusCode < 400) {
        if (isAuthRedirectLocation(resp.headers.location)) {
          lastAuthError = true;
        }
        continue;
      }
      if (resp.statusCode >= 200 && resp.statusCode < 300 && resp.json !== null) {
        const avatars = extractAvatarArray(resp.json);
        if (avatars !== null) {
          return { ok: true, mode: 'json', listPath, avatars, raw: resp.json };
        }
      }
    } catch {
      // Try next candidate
    }
  }

  // Fallback for SSR HTML management interfaces: read live /management/avatars HTML directly
  const htmlRes = await fetchLiveManagementAvatarsHtml({
    port,
    useHttp,
    cookieHeader,
    nativeAuthHeader,
  });
  if (htmlRes.ok) {
    return {
      ok: true,
      mode: 'html',
      listPath: '/management/avatars',
      avatars: htmlRes.avatars,
      html: htmlRes.html,
      formInfo: htmlRes.formInfo,
    };
  }
  if (htmlRes.needsManagementLogin) {
    lastAuthError = true;
  }
  if (htmlRes.statusCode) {
    lastStatus = htmlRes.statusCode;
  }

  return {
    ok: false,
    needsManagementLogin: lastAuthError,
    statusCode: lastStatus,
    avatars: [],
  };
}

/**
 * Streaming zero-dependency multipart/form-data parser that writes uploaded
 * files directly to tempDir on disk so 500 MB MP4 videos never exhaust RAM.
 */
function parseMultipartStreamToDisk(req, tempDir) {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers['content-type'] || '');
    const boundaryMatch = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType);
    if (!boundaryMatch) {
      reject(new Error('Expected multipart/form-data upload with boundary.'));
      return;
    }

    const boundary = boundaryMatch[1] || boundaryMatch[2];
    const startDelim = Buffer.from(`--${boundary}`);
    const nextDelim = Buffer.from(`\r\n--${boundary}`);
    const headerEndDelim = Buffer.from('\r\n\r\n');

    fs.mkdirSync(tempDir, { recursive: true });

    const fields = {};
    const files = {};
    let totalBytes = 0;
    let state = 'preamble'; // 'preamble' | 'headers' | 'body' | 'done'
    let buf = Buffer.alloc(0);
    let currentPart = null;
    let failed = false;

    const fail = (err) => {
      if (failed) return;
      failed = true;
      if (currentPart && currentPart.writeStream) {
        try {
          currentPart.writeStream.destroy();
        } catch {}
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const openPart = (rawHeaderText) => {
      let fieldName = '';
      let filename = '';
      let partContentType = 'application/octet-stream';
      for (const line of rawHeaderText.split('\r\n')) {
        const lower = line.toLowerCase();
        if (lower.startsWith('content-disposition:')) {
          const nameM = /\bname="([^"]+)"/i.exec(line);
          if (nameM) fieldName = nameM[1];
          const fileM = /\bfilename="([^"]*)"/i.exec(line);
          if (fileM) filename = path.basename(fileM[1]);
        } else if (lower.startsWith('content-type:')) {
          partContentType = line.slice('content-type:'.length).trim() || partContentType;
        }
      }

      if (filename) {
        const safeName = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        const filePath = path.join(tempDir, safeName);
        const ws = fs.createWriteStream(filePath);
        ws.on('error', (err) => fail(err));
        currentPart = {
          isFile: true,
          fieldName,
          filename,
          contentType: partContentType,
          filePath,
          writeStream: ws,
          size: 0,
          headerBytes: Buffer.alloc(0),
        };
      } else {
        currentPart = {
          isFile: false,
          fieldName,
          chunks: [],
          size: 0,
        };
      }
    };

    const writePartData = (slice) => {
      if (!currentPart || slice.length === 0) return;
      currentPart.size += slice.length;
      if (currentPart.isFile) {
        const limit =
          currentPart.fieldName === 'staticImage' ? MAX_AVATAR_IMAGE_BYTES : MAX_AVATAR_VIDEO_BYTES;
        if (currentPart.size > limit) {
          fail(
            new Error(
              currentPart.fieldName === 'staticImage'
                ? 'Static image exceeds 20 MB maximum.'
                : `Video "${currentPart.fieldName}" exceeds 500 MB maximum.`
            )
          );
          return;
        }
        if (currentPart.headerBytes.length < 16) {
          currentPart.headerBytes = Buffer.concat([currentPart.headerBytes, slice]).subarray(0, 16);
        }
        currentPart.writeStream.write(slice);
      } else if (currentPart.size <= 256 * 1024) {
        currentPart.chunks.push(Buffer.from(slice));
      }
    };

    const pendingCloses = [];

    const closeCurrentPart = () => {
      if (!currentPart) return;
      const part = currentPart;
      currentPart = null;
      if (part.isFile) {
        pendingCloses.push(
          new Promise((resClose, rejClose) => {
            part.writeStream.end(() => resClose());
            part.writeStream.on('error', rejClose);
          })
        );
        if (part.fieldName) {
          files[part.fieldName] = {
            fieldName: part.fieldName,
            filename: part.filename,
            contentType: part.contentType,
            filePath: part.filePath,
            size: part.size,
            headerBytes: part.headerBytes,
          };
        }
      } else if (part.fieldName) {
        fields[part.fieldName] = Buffer.concat(part.chunks).toString('utf8');
      }
    };

    const processBuffer = () => {
      while (!failed && state !== 'done') {
        if (state === 'preamble') {
          const idx = buf.indexOf(startDelim);
          if (idx === -1) {
            if (buf.length > startDelim.length) {
              buf = buf.subarray(buf.length - startDelim.length);
            }
            return;
          }
          const after = idx + startDelim.length;
          if (buf.length < after + 2) return;
          if (buf[after] === 0x2d && buf[after + 1] === 0x2d) {
            state = 'done';
            buf = Buffer.alloc(0);
            return;
          }
          if (buf[after] === 0x0d && buf[after + 1] === 0x0a) {
            buf = buf.subarray(after + 2);
            state = 'headers';
          } else {
            buf = buf.subarray(after);
          }
        } else if (state === 'headers') {
          const idx = buf.indexOf(headerEndDelim);
          if (idx === -1) {
            if (buf.length > 32 * 1024) {
              fail(new Error('Multipart part headers too large.'));
            }
            return;
          }
          const rawHeaderText = buf.subarray(0, idx).toString('utf8');
          buf = buf.subarray(idx + 4);
          openPart(rawHeaderText);
          state = 'body';
        } else if (state === 'body') {
          const idx = buf.indexOf(nextDelim);
          if (idx !== -1) {
            writePartData(buf.subarray(0, idx));
            closeCurrentPart();
            const after = idx + nextDelim.length;
            if (buf.length < after + 2) {
              // Keep just the delimiter suffix so next chunk resolves `--` vs `\r\n`
              buf = buf.subarray(idx);
              state = 'after_delim';
              return;
            }
            if (buf[after] === 0x2d && buf[after + 1] === 0x2d) {
              state = 'done';
              buf = Buffer.alloc(0);
              return;
            }
            if (buf[after] === 0x0d && buf[after + 1] === 0x0a) {
              buf = buf.subarray(after + 2);
              state = 'headers';
            } else {
              buf = buf.subarray(after);
              state = 'headers';
            }
          } else {
            const safeKeep = nextDelim.length + 2;
            if (buf.length > safeKeep) {
              const flushLen = buf.length - safeKeep;
              writePartData(buf.subarray(0, flushLen));
              buf = buf.subarray(flushLen);
            }
            return;
          }
        } else if (state === 'after_delim') {
          const after = nextDelim.length;
          if (buf.length < after + 2) return;
          if (buf[after] === 0x2d && buf[after + 1] === 0x2d) {
            state = 'done';
            buf = Buffer.alloc(0);
            return;
          }
          if (buf[after] === 0x0d && buf[after + 1] === 0x0a) {
            buf = buf.subarray(after + 2);
            state = 'headers';
          } else {
            buf = buf.subarray(after);
            state = 'headers';
          }
        }
      }
    };

    req.on('data', (chunk) => {
      if (failed) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_AVATAR_TOTAL_BYTES) {
        fail(new Error('Total avatar upload size exceeds limit.'));
        return;
      }
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      processBuffer();
    });

    req.on('error', (err) => fail(err));

    req.on('end', () => {
      if (failed) return;
      processBuffer();
      closeCurrentPart();
      Promise.all(pendingCloses)
        .then(() => resolve({ fields, files }))
        .catch((err) => fail(err));
    });
  });
}

function validateUploadedAvatarFiles(files) {
  if (files.staticImage && files.staticImage.size > 0) {
    const h = files.staticImage.headerBytes || Buffer.alloc(0);
    const isPng = h.length >= 4 && h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4e && h[3] === 0x47;
    const isJpg = h.length >= 3 && h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff;
    const isWebp =
      h.length >= 12 &&
      h.subarray(0, 4).toString('ascii') === 'RIFF' &&
      h.subarray(8, 12).toString('ascii') === 'WEBP';
    if (!isPng && !isJpg && !isWebp) {
      throw new Error('Static image must be a valid PNG, JPEG, or WebP file.');
    }
  }

  for (const slot of ['introVideo', 'listeningVideo', 'speakingVideo']) {
    const f = files[slot];
    if (!f || f.size === 0) continue;
    const h = f.headerBytes || Buffer.alloc(0);
    const isMp4 = h.length >= 8 && h.subarray(4, 8).toString('ascii') === 'ftyp';
    const isWebm =
      h.length >= 4 && h[0] === 0x1a && h[1] === 0x45 && h[2] === 0xdf && h[3] === 0xa3;
    if (!isMp4 && !isWebm) {
      throw new Error(`Uploaded ${slot} must be a valid MP4 video file.`);
    }
  }
}

function streamMultipartToLocalServer({
  port,
  useHttp,
  reqPath,
  cookieHeader,
  nativeAuthHeader,
  incomingHost = '',
  userAgent = '',
  csrfToken = '',
  textParts,
  fileParts,
}) {
  return new Promise((resolve, reject) => {
    const boundary = `----HHHStudioAvatar${crypto.randomBytes(12).toString('hex')}`;
    const segments = [];

    for (const part of textParts) {
      if (part.value === undefined || part.value === null) continue;
      const headBuf = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"\r\n\r\n${String(part.value)}\r\n`,
        'utf8'
      );
      segments.push({ type: 'buffer', buf: headBuf, length: headBuf.length });
    }

    for (const fp of fileParts) {
      if (!fp || !fp.filePath || !fs.existsSync(fp.filePath)) continue;
      const stat = fs.statSync(fp.filePath);
      const safeFile = String(fp.filename || 'upload.bin').replace(/["\r\n]/g, '_');
      const headBuf = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${fp.name}"; filename="${safeFile}"\r\nContent-Type: ${fp.contentType || 'application/octet-stream'}\r\n\r\n`,
        'utf8'
      );
      const tailBuf = Buffer.from('\r\n', 'utf8');
      segments.push({ type: 'buffer', buf: headBuf, length: headBuf.length });
      segments.push({ type: 'file', filePath: fp.filePath, length: stat.size });
      segments.push({ type: 'buffer', buf: tailBuf, length: tailBuf.length });
    }

    const closingBuf = Buffer.from(`--${boundary}--\r\n`, 'utf8');
    segments.push({ type: 'buffer', buf: closingBuf, length: closingBuf.length });

    const totalLength = segments.reduce((sum, s) => sum + s.length, 0);
    const scheme = useHttp ? 'http' : 'https';
    const cleanHost = String(incomingHost || '').split(',')[0].trim();
    const targetHost = cleanHost || `127.0.0.1:${port}`;
    const targetScheme = cleanHost ? 'https' : scheme;
    const headers = {
      Host: targetHost,
      Origin: `${targetScheme}://${targetHost}`,
      Referer: `${targetScheme}://${targetHost}/management/avatars`,
      ...(cleanHost && cleanHost !== `127.0.0.1:${port}`
        ? { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': cleanHost }
        : {}),
      ...(userAgent ? { 'User-Agent': userAgent } : {}),
      ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(totalLength),
      Accept: 'text/html,application/json,*/*',
    };
    if (cookieHeader) headers.Cookie = cookieHeader;
    if (nativeAuthHeader) headers.Authorization = nativeAuthHeader;

    const mod = useHttp ? http : https;
    const outReq = mod.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method: 'POST',
        headers,
        timeout: 600000,
        ...(useHttp ? {} : { rejectUnauthorized: false }),
      },
      (outRes) => {
        const chunks = [];
        outRes.on('data', (c) => chunks.push(c));
        outRes.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(rawText);
          } catch {
            json = null;
          }
          resolve({
            statusCode: outRes.statusCode || 0,
            headers: outRes.headers || {},
            rawText,
            json,
          });
        });
      }
    );

    outReq.on('timeout', () => {
      outReq.destroy(new Error(`Avatar upload to ${reqPath} timed out.`));
    });
    outReq.on('error', (err) => reject(err));

    let segIdx = 0;
    const writeNext = () => {
      if (segIdx >= segments.length) {
        outReq.end();
        return;
      }
      const seg = segments[segIdx++];
      if (seg.type === 'buffer') {
        const ok = outReq.write(seg.buf);
        if (ok) {
          writeNext();
        } else {
          outReq.once('drain', writeNext);
        }
      } else {
        const rs = fs.createReadStream(seg.filePath);
        rs.on('error', (err) => outReq.destroy(err));
        rs.on('end', writeNext);
        rs.pipe(outReq, { end: false });
      }
    };

    writeNext();
  });
}

function streamRawFileToLocalServer({
  port,
  useHttp,
  method = 'PUT',
  reqPath,
  contentType,
  filePath,
  cookieHeader,
  managementPassword,
  incomingHost = '',
}) {
  return new Promise((resolve, reject) => {
    if (!filePath || !fs.existsSync(filePath)) {
      reject(new Error(`Missing upload file for ${reqPath}`));
      return;
    }
    const stat = fs.statSync(filePath);
    const scheme = useHttp ? 'http' : 'https';
    const cleanHost = String(incomingHost || '').split(',')[0].trim();
    const targetHost = cleanHost || `127.0.0.1:${port}`;
    const targetScheme = cleanHost ? 'https' : scheme;
    const headers = {
      Host: targetHost,
      Origin: `${targetScheme}://${targetHost}`,
      Referer: `${targetScheme}://${targetHost}/management/avatars`,
      'Content-Type': contentType,
      'Content-Length': String(stat.size),
      Accept: 'application/json',
    };
    if (cookieHeader) headers.Cookie = cookieHeader;
    if (managementPassword) headers['x-management-password'] = managementPassword;

    const mod = useHttp ? http : https;
    const outReq = mod.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers,
        timeout: 600000,
        ...(useHttp ? {} : { rejectUnauthorized: false }),
      },
      (outRes) => {
        const chunks = [];
        outRes.on('data', (c) => chunks.push(c));
        outRes.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(rawText);
          } catch {
            json = null;
          }
          resolve({
            statusCode: outRes.statusCode || 0,
            headers: outRes.headers || {},
            rawText,
            json,
          });
        });
      }
    );

    outReq.on('timeout', () => outReq.destroy(new Error(`Upload to ${reqPath} timed out.`)));
    outReq.on('error', (err) => reject(err));

    const rs = fs.createReadStream(filePath);
    rs.on('error', (err) => outReq.destroy(err));
    rs.pipe(outReq);
  });
}

async function fetchBharatHeritageGuides({ port, useHttp, cookieHeader = '' }) {
  try {
    const resp = await localHttpsRequest({
      port,
      useHttp,
      method: 'GET',
      reqPath: '/kiosk/api/guides',
      headers: {
        Accept: 'application/json',
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
      timeoutMs: 10000,
    });
    if (resp.statusCode === 200 && Array.isArray(resp.json)) {
      return { ok: true, avatars: resp.json };
    }
  } catch {
    // Fallback to generic list
  }
  return { ok: false, avatars: [] };
}

async function obtainBharatHeritageManagementSession({
  port,
  useHttp,
  cookieHeader = '',
  username = '',
  password = '',
  incomingHost = '',
}) {
  const siteCreds = readBharatHeritageSiteCredentials();
  const effectiveUser = String(username || siteCreds.username || '').trim();
  const effectivePass = String(password || siteCreds.password || '');

  // Reuse an already-valid session cookie if it accesses /management/avatars directly
  if (cookieHeader) {
    const check = await fetchLiveManagementAvatarsHtml({
      port,
      useHttp,
      cookieHeader,
      nativeAuthHeader: '',
      incomingHost,
    });
    if (check.ok) {
      const merged = check.setCookie ? mergeCookieHeaders(cookieHeader, check.setCookie) : cookieHeader;
      cachedManagementSessionCookie = merged;
      return { ok: true, cookie: merged, managementPassword: effectivePass };
    }
  }

  if (!effectiveUser || !effectivePass) {
    return { ok: false, cookie: '', managementPassword: effectivePass, error: '' };
  }

  const formBody = new URLSearchParams({
    username: effectiveUser,
    password: effectivePass,
  }).toString();

  try {
    const loginResp = await localHttpsRequest({
      port,
      useHttp,
      method: 'POST',
      reqPath: '/management/login',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': String(Buffer.byteLength(formBody)),
        Accept: 'text/html,application/xhtml+xml,*/*',
      },
      body: formBody,
      timeoutMs: 10000,
    });

    if (loginResp.statusCode >= 300 && loginResp.statusCode < 400 && loginResp.headers['set-cookie']) {
      const newCookie = mergeCookieHeaders('', loginResp.headers['set-cookie']);
      if (newCookie) {
        cachedManagementSessionCookie = newCookie;
        return { ok: true, cookie: newCookie, managementPassword: effectivePass };
      }
    }

    const errText = extractErrorFromManagementHtml(loginResp.rawText) || 'The username or password is incorrect.';
    return { ok: false, cookie: '', managementPassword: '', error: errText };
  } catch (err) {
    return {
      ok: false,
      cookie: '',
      managementPassword: '',
      error: err instanceof Error ? err.message : 'Unable to reach /management/login.',
    };
  }
}

async function createAvatarViaBharatHeritageDraftApi({
  port,
  useHttp,
  cookieHeader,
  managementPassword,
  incomingHost = '',
  avatarName,
  description,
  systemPrompt,
  files,
}) {
  if (!files.staticImage || !files.staticImage.filePath) {
    return {
      ok: false,
      statusCode: 400,
      error: 'A static portrait image (PNG, JPEG, or WebP) is required to create an avatar in /management/avatars.',
    };
  }

  const cleanName = String(avatarName || '').trim().slice(0, 80);
  const cleanDescription = (
    String(description || '').trim() || `${cleanName} — Sacred heritage guide.`
  ).slice(0, 500);
  const cleanPrompt = String(systemPrompt || '').trim().slice(0, 20000);
  const detailsPayload = JSON.stringify({
    name: cleanName,
    description: cleanDescription,
    systemPrompt: cleanPrompt,
  });

  const scheme = useHttp ? 'http' : 'https';
  const cleanHost = String(incomingHost || '').split(',')[0].trim();
  const targetHost = cleanHost || `127.0.0.1:${port}`;
  const targetScheme = cleanHost ? 'https' : scheme;

  const jsonHeaders = {
    Host: targetHost,
    Origin: `${targetScheme}://${targetHost}`,
    Referer: `${targetScheme}://${targetHost}/management/avatars`,
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(detailsPayload)),
    Accept: 'application/json',
    Cookie: cookieHeader,
    'x-management-password': managementPassword,
  };

  // Step 1: Prepare avatar draft & reserve slug
  const prepareResp = await localHttpsRequest({
    port,
    useHttp,
    method: 'POST',
    reqPath: '/management/api/avatars/prepare',
    headers: jsonHeaders,
    body: detailsPayload,
    timeoutMs: 20000,
  });

  if (prepareResp.statusCode === 404) {
    return { notSupported: true };
  }
  if (prepareResp.statusCode >= 300 && prepareResp.statusCode < 400 && isAuthRedirectLocation(prepareResp.headers.location)) {
    return {
      ok: false,
      statusCode: 401,
      needsManagementLogin: true,
      error: 'Management session expired while preparing avatar draft.',
    };
  }
  if (prepareResp.statusCode !== 200 || !prepareResp.json || typeof prepareResp.json.avatarId !== 'string') {
    return {
      ok: false,
      statusCode: prepareResp.statusCode || 502,
      needsManagementLogin: prepareResp.statusCode === 403,
      error:
        (prepareResp.json && prepareResp.json.error) ||
        `Native /management/api/avatars/prepare returned HTTP ${prepareResp.statusCode}.`,
    };
  }

  const avatarId = String(prepareResp.json.avatarId).trim();
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(avatarId)) {
    return { ok: false, statusCode: 502, error: 'Received an invalid avatarId from /management/api/avatars/prepare.' };
  }

  // Step 2: Upload portrait image (magic-byte-matched Content-Type)
  const imageContentType = detectImageContentTypeFromHeader(
    files.staticImage.headerBytes,
    files.staticImage.contentType
  );
  const imgResp = await streamRawFileToLocalServer({
    port,
    useHttp,
    method: 'PUT',
    reqPath: `/management/api/avatar-drafts/${encodeURIComponent(avatarId)}/image`,
    contentType: imageContentType,
    filePath: files.staticImage.filePath,
    cookieHeader,
    managementPassword,
    incomingHost,
  });
  if (imgResp.statusCode !== 200) {
    return {
      ok: false,
      statusCode: imgResp.statusCode || 502,
      needsManagementLogin: imgResp.statusCode === 403,
      error:
        (imgResp.json && imgResp.json.error) ||
        `Static image upload failed (HTTP ${imgResp.statusCode}).`,
    };
  }

  // Step 3: Upload required listening & speaking MP4 loops, plus optional intro MP4
  const videoUploads = [
    { videoType: 'listening', file: files.listeningVideo },
    { videoType: 'speaking', file: files.speakingVideo },
    ...(files.introVideo && files.introVideo.filePath ? [{ videoType: 'intro', file: files.introVideo }] : []),
  ];
  for (const item of videoUploads) {
    const vidResp = await streamRawFileToLocalServer({
      port,
      useHttp,
      method: 'PUT',
      reqPath: `/management/api/avatar-drafts/${encodeURIComponent(avatarId)}/video/${item.videoType}`,
      contentType: 'video/mp4',
      filePath: item.file.filePath,
      cookieHeader,
      managementPassword,
      incomingHost,
    });
    if (vidResp.statusCode !== 200) {
      return {
        ok: false,
        statusCode: vidResp.statusCode || 502,
        needsManagementLogin: vidResp.statusCode === 403,
        error:
          (vidResp.json && vidResp.json.error) ||
          `${item.videoType} video upload failed (HTTP ${vidResp.statusCode}).`,
      };
    }
  }

  // Step 4: Finalize draft into avatar catalog (immediately live in /management/avatars & /kiosk/avatars)
  const finalizeResp = await localHttpsRequest({
    port,
    useHttp,
    method: 'POST',
    reqPath: `/management/api/avatar-drafts/${encodeURIComponent(avatarId)}/finalize`,
    headers: jsonHeaders,
    body: detailsPayload,
    timeoutMs: 30000,
  });
  if (finalizeResp.statusCode !== 201 || !finalizeResp.json || finalizeResp.json.created !== true) {
    return {
      ok: false,
      statusCode: finalizeResp.statusCode || 502,
      needsManagementLogin: finalizeResp.statusCode === 403,
      error:
        (finalizeResp.json && finalizeResp.json.error) ||
        `Avatar finalize failed (HTTP ${finalizeResp.statusCode}).`,
    };
  }

  return {
    ok: true,
    avatarId,
    avatar: finalizeResp.json.avatar || { id: avatarId, name: cleanName },
  };
}

function pipeIncomingRequestToLocalDraft({
  req,
  port,
  useHttp,
  reqPath,
  contentType,
  cookieHeader,
  managementPassword,
  incomingHost = '',
}) {
  return new Promise((resolve, reject) => {
    const scheme = useHttp ? 'http' : 'https';
    const cleanHost = String(incomingHost || '').split(',')[0].trim();
    const targetHost = cleanHost || `127.0.0.1:${port}`;
    const targetScheme = cleanHost ? 'https' : scheme;
    const headers = {
      Host: targetHost,
      Origin: `${targetScheme}://${targetHost}`,
      Referer: `${targetScheme}://${targetHost}/management/avatars`,
      'Content-Type': contentType,
      Accept: 'application/json',
    };
    if (req.headers['content-length']) {
      headers['Content-Length'] = String(req.headers['content-length']);
    }
    if (cookieHeader) headers.Cookie = cookieHeader;
    if (managementPassword) headers['x-management-password'] = managementPassword;

    const mod = useHttp ? http : https;
    const outReq = mod.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method: 'PUT',
        headers,
        timeout: 0,
        ...(useHttp ? {} : { rejectUnauthorized: false }),
      },
      (outRes) => {
        const chunks = [];
        outRes.on('data', (c) => chunks.push(c));
        outRes.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(rawText);
          } catch {
            json = null;
          }
          resolve({
            statusCode: outRes.statusCode || 0,
            headers: outRes.headers || {},
            rawText,
            json,
          });
        });
      }
    );

    outReq.on('error', (err) => reject(err));
    req.on('error', (err) => {
      outReq.destroy(err);
      reject(err);
    });
    req.on('aborted', () => {
      outReq.destroy(new Error('Client aborted upload.'));
    });

    req.pipe(outReq);
    req.resume();
  });
}

async function selectExistingAvatarOnSession({
  port,
  useHttp,
  cookieHeader,
  avatarId,
  incomingHost = '',
}) {
  const cleanHost = String(incomingHost || '').split(',')[0].trim();
  const targetHost = cleanHost || `127.0.0.1:${port}`;
  const targetScheme = cleanHost ? 'https' : useHttp ? 'http' : 'https';
  const formBody = new URLSearchParams({ avatar: avatarId }).toString();
  const resp = await localHttpsRequest({
    port,
    useHttp,
    method: 'POST',
    reqPath: '/management/select-avatar',
    headers: {
      Host: targetHost,
      Origin: `${targetScheme}://${targetHost}`,
      Referer: `${targetScheme}://${targetHost}/management/avatars`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': String(Buffer.byteLength(formBody)),
      Accept: 'text/html,*/*',
      Cookie: cookieHeader,
    },
    body: formBody,
    timeoutMs: 10000,
  });
  const loc = String(resp.headers.location || '');
  if (resp.statusCode >= 300 && resp.statusCode < 400 && isAuthRedirectLocation(loc)) {
    return { ok: false, needsManagementLogin: true, error: 'Management session expired.' };
  }
  if (loc === '/management/avatars') {
    return { ok: false, notFound: true, error: `Avatar "${avatarId}" was not found on the HoloBox.` };
  }
  if (resp.statusCode >= 300 && resp.statusCode < 400 && loc.startsWith('/management')) {
    return { ok: true };
  }
  return {
    ok: false,
    error: `Unable to select avatar "${avatarId}" in management (HTTP ${resp.statusCode}).`,
  };
}

function handleMonitorHttpRequest(req, res, isAuthorizedRequest, serverCtx = {}) {
  let parsedUrl;
  try {
    parsedUrl = new URL(req.url || '/', 'https://localhost');
  } catch {
    return false;
  }

  const pathname = parsedUrl.pathname;
  const isRebootRoute = pathname === '/management/monitor/reboot';
  const isCapabilitiesRoute = pathname === '/management/monitor/capabilities';
  const isAvatarsBridgeRoute = pathname === '/management/monitor/avatars';
  const isAvatarPrepareRoute = pathname === '/management/monitor/avatars/prepare';
  const draftImageMatch = pathname.match(/^\/management\/monitor\/avatars\/draft\/([a-z0-9][a-z0-9-]{1,62})\/image$/);
  const draftVideoMatch = pathname.match(
    /^\/management\/monitor\/avatars\/draft\/([a-z0-9][a-z0-9-]{1,62})\/video\/(intro|listening|speaking)$/
  );
  const draftFinalizeMatch = pathname.match(
    /^\/management\/monitor\/avatars\/draft\/([a-z0-9][a-z0-9-]{1,62})\/finalize$/
  );
  const existingImageMatch = pathname.match(
    /^\/management\/monitor\/avatars\/existing\/([a-z0-9][a-z0-9-]{1,62})\/image$/
  );
  const existingVideoMatch = pathname.match(
    /^\/management\/monitor\/avatars\/existing\/([a-z0-9][a-z0-9-]{1,62})\/video\/(intro|listening|speaking)$/
  );
  const existingDetailsMatch = pathname.match(
    /^\/management\/monitor\/avatars\/existing\/([a-z0-9][a-z0-9-]{1,62})\/details$/
  );
  const isAnyAvatarDirectDraftRoute = Boolean(
    isAvatarPrepareRoute ||
      draftImageMatch ||
      draftVideoMatch ||
      draftFinalizeMatch ||
      existingImageMatch ||
      existingVideoMatch ||
      existingDetailsMatch
  );

  if (!isRebootRoute && !isCapabilitiesRoute && !isAvatarsBridgeRoute && !isAnyAvatarDirectDraftRoute) {
    return false;
  }

  const originHeader = String(req.headers.origin || '');
  const originOk = originHeader ? isAllowedOrigin(req) : isSameOriginOrAllowed(req);
  const corsOrigin = originHeader && originOk ? originHeader : '';

  if (req.method === 'OPTIONS') {
    if (!originOk) {
      res.writeHead(403, { 'Cache-Control': 'no-store' });
      res.end();
      return true;
    }
    res.writeHead(204, {
      ...(corsOrigin
        ? {
            'Access-Control-Allow-Origin': corsOrigin,
            'Access-Control-Allow-Credentials': 'true',
            Vary: 'Origin',
          }
        : {}),
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Management-Username, X-Management-Password',
      'Access-Control-Allow-Private-Network': 'true',
      'Access-Control-Max-Age': '600',
    });
    res.end();
    return true;
  }

  if (!originOk) {
    sendJson(res, 403, { error: 'Origin not allowed' }, '');
    return true;
  }

  const authHeader = String(req.headers.authorization || '');
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!isTokenOrSessionAuthorized(req, bearerToken, isAuthorizedRequest)) {
    sendJson(res, 401, { error: 'Unauthorized' }, corsOrigin);
    return true;
  }

  if (isAnyAvatarDirectDraftRoute) {
    // Pause streaming PUT requests immediately so zero bytes are lost while ensuring management session
    if (req.method === 'PUT') {
      req.pause();
    }
    const port = getLocalServerPort(serverCtx.server);
    const useHttp = Boolean(serverCtx.useHttp);
    const hdrUser = String(req.headers['x-management-username'] || '').trim();
    const hdrPass = String(req.headers['x-management-password'] || '');
    const incomingCookie = String(req.headers.cookie || '').trim();
    const incomingHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const effectiveHost = cachedManagementHost || incomingHost;
    const scheme = useHttp ? 'http' : 'https';
    const targetHost = effectiveHost || `127.0.0.1:${port}`;
    const targetScheme = effectiveHost ? 'https' : scheme;

    const getFreshSession = async (forceRelogin = false) => {
      if (forceRelogin) {
        cachedManagementSessionCookie = '';
      }
      const initialCookie = forceRelogin ? '' : mergeCookieHeaders(cachedManagementSessionCookie, incomingCookie);
      return obtainBharatHeritageManagementSession({
        port,
        useHttp,
        cookieHeader: initialCookie,
        username: hdrUser,
        password: hdrPass,
        incomingHost: effectiveHost,
      });
    };

    if (isAvatarPrepareRoute && req.method === 'POST') {
      void (async () => {
        try {
          const body = await readJsonBodyLimited(req);
          const cleanName = String(body.name || '').trim().slice(0, 80);
          const cleanDescription = (
            String(body.description || '').trim() || `${cleanName} — Sacred heritage guide.`
          ).slice(0, 500);
          const cleanPrompt = String(body.systemPrompt || '').trim().slice(0, 20000);
          const payload = JSON.stringify({
            name: cleanName,
            description: cleanDescription,
            systemPrompt: cleanPrompt,
          });

          let sess = await getFreshSession(false);
          if (!sess.ok || !sess.managementPassword) {
            sendJson(
              res,
              401,
              {
                ok: false,
                pluginVersion: PLUGIN_VERSION,
                needsManagementLogin: true,
                error: sess.error || 'Management credentials required to prepare avatar draft.',
              },
              corsOrigin
            );
            return;
          }

          let prepResp = null;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            if (attempt > 0) {
              sess = await getFreshSession(true);
              if (!sess.ok) break;
            }
            prepResp = await localHttpsRequest({
              port,
              useHttp,
              method: 'POST',
              reqPath: '/management/api/avatars/prepare',
              headers: {
                Host: targetHost,
                Origin: `${targetScheme}://${targetHost}`,
                Referer: `${targetScheme}://${targetHost}/management/avatars`,
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(payload)),
                Accept: 'application/json',
                Cookie: sess.cookie,
                'x-management-password': sess.managementPassword,
              },
              body: payload,
              timeoutMs: 20000,
            });
            const bounced =
              prepResp.statusCode >= 300 &&
              prepResp.statusCode < 400 &&
              isAuthRedirectLocation(prepResp.headers.location);
            if (!bounced) break;
          }

          if (!prepResp || prepResp.statusCode !== 200 || !prepResp.json || !prepResp.json.avatarId) {
            const st = prepResp ? prepResp.statusCode : 502;
            const bounced =
              prepResp &&
              prepResp.statusCode >= 300 &&
              prepResp.statusCode < 400 &&
              isAuthRedirectLocation(prepResp.headers.location);
            sendJson(
              res,
              bounced || st === 403 ? 401 : st >= 400 && st < 600 ? st : 502,
              {
                ok: false,
                pluginVersion: PLUGIN_VERSION,
                needsManagementLogin: Boolean(bounced || st === 403),
                error:
                  (prepResp && prepResp.json && prepResp.json.error) ||
                  `Native /management/api/avatars/prepare returned HTTP ${st}.`,
              },
              corsOrigin
            );
            return;
          }

          sendJson(
            res,
            200,
            { ok: true, pluginVersion: PLUGIN_VERSION, avatarId: prepResp.json.avatarId },
            corsOrigin
          );
        } catch (err) {
          sendJson(
            res,
            500,
            { ok: false, error: err instanceof Error ? err.message : 'Unable to prepare avatar draft.' },
            corsOrigin
          );
        }
      })();
      return true;
    }

    if ((draftImageMatch || draftVideoMatch) && req.method === 'PUT') {
      void (async () => {
        try {
          const sess = await getFreshSession(false);
          if (!sess.ok || !sess.managementPassword) {
            req.resume();
            sendJson(
              res,
              401,
              {
                ok: false,
                pluginVersion: PLUGIN_VERSION,
                needsManagementLogin: true,
                error: sess.error || 'Management session unavailable for draft upload.',
              },
              corsOrigin
            );
            return;
          }

          const targetPath = draftImageMatch
            ? `/management/api/avatar-drafts/${encodeURIComponent(draftImageMatch[1])}/image`
            : `/management/api/avatar-drafts/${encodeURIComponent(draftVideoMatch[1])}/video/${draftVideoMatch[2]}`;
          const rawCt = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
          const contentType = draftImageMatch
            ? rawCt === 'image/jpeg' || rawCt === 'image/webp' || rawCt === 'image/png'
              ? rawCt
              : 'image/png'
            : 'video/mp4';

          const upResp = await pipeIncomingRequestToLocalDraft({
            req,
            port,
            useHttp,
            reqPath: targetPath,
            contentType,
            cookieHeader: sess.cookie,
            managementPassword: sess.managementPassword,
            incomingHost: effectiveHost,
          });

          const bounced =
            upResp.statusCode >= 300 &&
            upResp.statusCode < 400 &&
            isAuthRedirectLocation(upResp.headers.location);
          if (bounced) {
            cachedManagementSessionCookie = '';
          }
          if (upResp.statusCode !== 200) {
            sendJson(
              res,
              bounced || upResp.statusCode === 403
                ? 401
                : upResp.statusCode >= 400 && upResp.statusCode < 600
                  ? upResp.statusCode
                  : 502,
              {
                ok: false,
                pluginVersion: PLUGIN_VERSION,
                needsManagementLogin: Boolean(bounced || upResp.statusCode === 403),
                error:
                  (upResp.json && upResp.json.error) ||
                  `Draft asset upload to ${targetPath} returned HTTP ${upResp.statusCode}.`,
              },
              corsOrigin
            );
            return;
          }

          sendJson(
            res,
            200,
            { ok: true, pluginVersion: PLUGIN_VERSION, ...(upResp.json || { uploaded: true }) },
            corsOrigin
          );
        } catch (err) {
          sendJson(
            res,
            500,
            { ok: false, error: err instanceof Error ? err.message : 'Unable to stream draft asset.' },
            corsOrigin
          );
        }
      })();
      return true;
    }

    if (draftFinalizeMatch && req.method === 'POST') {
      void (async () => {
        try {
          const avatarId = draftFinalizeMatch[1];
          const body = await readJsonBodyLimited(req);
          const cleanName = String(body.name || '').trim().slice(0, 80);
          const cleanDescription = (
            String(body.description || '').trim() || `${cleanName} — Sacred heritage guide.`
          ).slice(0, 500);
          const cleanPrompt = String(body.systemPrompt || '').trim().slice(0, 20000);
          const payload = JSON.stringify({
            name: cleanName,
            description: cleanDescription,
            systemPrompt: cleanPrompt,
          });

          let sess = await getFreshSession(false);
          if (!sess.ok || !sess.managementPassword) {
            sendJson(
              res,
              401,
              {
                ok: false,
                pluginVersion: PLUGIN_VERSION,
                needsManagementLogin: true,
                error: sess.error || 'Management credentials required to finalize avatar.',
              },
              corsOrigin
            );
            return;
          }

          let finResp = null;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            if (attempt > 0) {
              sess = await getFreshSession(true);
              if (!sess.ok) break;
            }
            finResp = await localHttpsRequest({
              port,
              useHttp,
              method: 'POST',
              reqPath: `/management/api/avatar-drafts/${encodeURIComponent(avatarId)}/finalize`,
              headers: {
                Host: targetHost,
                Origin: `${targetScheme}://${targetHost}`,
                Referer: `${targetScheme}://${targetHost}/management/avatars`,
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(payload)),
                Accept: 'application/json',
                Cookie: sess.cookie,
                'x-management-password': sess.managementPassword,
              },
              body: payload,
              timeoutMs: 30000,
            });
            const bounced =
              finResp.statusCode >= 300 &&
              finResp.statusCode < 400 &&
              isAuthRedirectLocation(finResp.headers.location);
            if (!bounced) break;
          }

          if (!finResp || finResp.statusCode !== 201 || !finResp.json || finResp.json.created !== true) {
            const st = finResp ? finResp.statusCode : 502;
            const bounced =
              finResp &&
              finResp.statusCode >= 300 &&
              finResp.statusCode < 400 &&
              isAuthRedirectLocation(finResp.headers.location);
            sendJson(
              res,
              bounced || st === 403 ? 401 : st >= 400 && st < 600 ? st : 502,
              {
                ok: false,
                pluginVersion: PLUGIN_VERSION,
                needsManagementLogin: Boolean(bounced || st === 403),
                error:
                  (finResp && finResp.json && finResp.json.error) ||
                  `Avatar finalize returned HTTP ${st}.`,
              },
              corsOrigin
            );
            return;
          }

          catalogMutationVersion = Date.now();
          const verifyGuides = await fetchBharatHeritageGuides({
            port,
            useHttp,
            cookieHeader: sess.cookie,
          });
          const verified = verifyGuides.ok
            ? verifyGuides.avatars.some((item) => item && item.id === avatarId)
            : true;

          sendJson(
            res,
            201,
            {
              ok: true,
              created: true,
              verified,
              pluginVersion: PLUGIN_VERSION,
              avatarId,
              avatar: finResp.json.avatar || { id: avatarId, name: cleanName },
              avatarsCount: verifyGuides.ok ? verifyGuides.avatars.length : null,
            },
            corsOrigin
          );
        } catch (err) {
          sendJson(
            res,
            500,
            { ok: false, error: err instanceof Error ? err.message : 'Unable to finalize avatar draft.' },
            corsOrigin
          );
        }
      })();
      return true;
    }

    if ((existingImageMatch || existingVideoMatch) && req.method === 'PUT') {
      void (async () => {
        try {
          const avatarId = existingImageMatch ? existingImageMatch[1] : existingVideoMatch[1];
          let sess = await getFreshSession(false);
          if (!sess.ok || !sess.managementPassword) {
            req.resume();
            sendJson(
              res,
              401,
              {
                ok: false,
                pluginVersion: PLUGIN_VERSION,
                needsManagementLogin: true,
                error: sess.error || 'Management session unavailable for avatar update.',
              },
              corsOrigin
            );
            return;
          }

          let sel = await selectExistingAvatarOnSession({
            port,
            useHttp,
            cookieHeader: sess.cookie,
            avatarId,
            incomingHost: effectiveHost,
          });
          if (sel.needsManagementLogin) {
            sess = await getFreshSession(true);
            if (sess.ok && sess.managementPassword) {
              sel = await selectExistingAvatarOnSession({
                port,
                useHttp,
                cookieHeader: sess.cookie,
                avatarId,
                incomingHost: effectiveHost,
              });
            }
          }
          if (!sel.ok) {
            req.resume();
            sendJson(
              res,
              sel.needsManagementLogin ? 401 : sel.notFound ? 404 : 502,
              {
                ok: false,
                pluginVersion: PLUGIN_VERSION,
                needsManagementLogin: Boolean(sel.needsManagementLogin),
                error: sel.error || `Unable to select avatar "${avatarId}" for update.`,
              },
              corsOrigin
            );
            return;
          }

          const targetPath = existingImageMatch
            ? '/management/api/avatar-image'
            : `/management/api/video/${existingVideoMatch[2]}`;
          const rawCt = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
          const contentType = existingImageMatch
            ? rawCt === 'image/jpeg' || rawCt === 'image/webp' || rawCt === 'image/png'
              ? rawCt
              : 'image/png'
            : 'video/mp4';

          const upResp = await pipeIncomingRequestToLocalDraft({
            req,
            port,
            useHttp,
            reqPath: targetPath,
            contentType,
            cookieHeader: sess.cookie,
            managementPassword: sess.managementPassword,
            incomingHost: effectiveHost,
          });

          const bounced =
            upResp.statusCode >= 300 &&
            upResp.statusCode < 400 &&
            isAuthRedirectLocation(upResp.headers.location);
          if (bounced) {
            cachedManagementSessionCookie = '';
          }
          if (upResp.statusCode !== 200) {
            sendJson(
              res,
              bounced || upResp.statusCode === 403
                ? 401
                : upResp.statusCode >= 400 && upResp.statusCode < 600
                  ? upResp.statusCode
                  : 502,
              {
                ok: false,
                pluginVersion: PLUGIN_VERSION,
                needsManagementLogin: Boolean(bounced || upResp.statusCode === 403),
                error:
                  (upResp.json && upResp.json.error) ||
                  `Avatar update to ${targetPath} returned HTTP ${upResp.statusCode}.`,
              },
              corsOrigin
            );
            return;
          }

          catalogMutationVersion = Date.now();
          sendJson(
            res,
            200,
            { ok: true, updated: true, avatarId, pluginVersion: PLUGIN_VERSION, ...(upResp.json || {}) },
            corsOrigin
          );
        } catch (err) {
          sendJson(
            res,
            500,
            { ok: false, error: err instanceof Error ? err.message : 'Unable to stream avatar update.' },
            corsOrigin
          );
        }
      })();
      return true;
    }

    if (existingDetailsMatch && req.method === 'POST') {
      void (async () => {
        try {
          const avatarId = existingDetailsMatch[1];
          const body = await readJsonBodyLimited(req);
          const cleanDescription = String(body.description || '').trim().slice(0, 500);
          const cleanPrompt = String(body.systemPrompt || '').trim().slice(0, 20000);

          let sess = await getFreshSession(false);
          if (!sess.ok || !sess.managementPassword) {
            sendJson(
              res,
              401,
              {
                ok: false,
                pluginVersion: PLUGIN_VERSION,
                needsManagementLogin: true,
                error: sess.error || 'Management credentials required to update avatar details.',
              },
              corsOrigin
            );
            return;
          }

          let sel = await selectExistingAvatarOnSession({
            port,
            useHttp,
            cookieHeader: sess.cookie,
            avatarId,
            incomingHost: effectiveHost,
          });
          if (sel.needsManagementLogin) {
            sess = await getFreshSession(true);
            if (sess.ok && sess.managementPassword) {
              sel = await selectExistingAvatarOnSession({
                port,
                useHttp,
                cookieHeader: sess.cookie,
                avatarId,
                incomingHost: effectiveHost,
              });
            }
          }
          if (!sel.ok) {
            sendJson(
              res,
              sel.needsManagementLogin ? 401 : sel.notFound ? 404 : 502,
              {
                ok: false,
                pluginVersion: PLUGIN_VERSION,
                needsManagementLogin: Boolean(sel.needsManagementLogin),
                error: sel.error || `Unable to select avatar "${avatarId}" for details update.`,
              },
              corsOrigin
            );
            return;
          }

          const postDetail = async (reqPath, payloadObj) => {
            const payloadStr = JSON.stringify(payloadObj);
            return localHttpsRequest({
              port,
              useHttp,
              method: 'POST',
              reqPath,
              headers: {
                Host: targetHost,
                Origin: `${targetScheme}://${targetHost}`,
                Referer: `${targetScheme}://${targetHost}/management`,
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(payloadStr)),
                Accept: 'application/json',
                Cookie: sess.cookie,
                'x-management-password': sess.managementPassword,
              },
              body: payloadStr,
              timeoutMs: 15000,
            });
          };

          if (cleanDescription) {
            const descResp = await postDetail('/management/api/description', {
              description: cleanDescription,
            });
            if (descResp.statusCode !== 200) {
              sendJson(
                res,
                descResp.statusCode === 403 ? 401 : descResp.statusCode || 502,
                {
                  ok: false,
                  pluginVersion: PLUGIN_VERSION,
                  needsManagementLogin: descResp.statusCode === 403,
                  error:
                    (descResp.json && descResp.json.error) ||
                    `Description update returned HTTP ${descResp.statusCode}.`,
                },
                corsOrigin
              );
              return;
            }
          }

          if (cleanPrompt) {
            const promptResp = await postDetail('/management/api/system-prompt', {
              systemPrompt: cleanPrompt,
            });
            if (promptResp.statusCode !== 200) {
              sendJson(
                res,
                promptResp.statusCode === 403 ? 401 : promptResp.statusCode || 502,
                {
                  ok: false,
                  pluginVersion: PLUGIN_VERSION,
                  needsManagementLogin: promptResp.statusCode === 403,
                  error:
                    (promptResp.json && promptResp.json.error) ||
                    `System prompt update returned HTTP ${promptResp.statusCode}.`,
                },
                corsOrigin
              );
              return;
            }
          }

          catalogMutationVersion = Date.now();
          const verifyGuides = await fetchBharatHeritageGuides({
            port,
            useHttp,
            cookieHeader: sess.cookie,
          });
          const verified = verifyGuides.ok
            ? verifyGuides.avatars.some((item) => item && item.id === avatarId)
            : true;

          sendJson(
            res,
            200,
            {
              ok: true,
              updated: true,
              verified,
              pluginVersion: PLUGIN_VERSION,
              avatarId,
              avatarsCount: verifyGuides.ok ? verifyGuides.avatars.length : null,
            },
            corsOrigin
          );
        } catch (err) {
          sendJson(
            res,
            500,
            { ok: false, error: err instanceof Error ? err.message : 'Unable to update avatar details.' },
            corsOrigin
          );
        }
      })();
      return true;
    }

    sendJson(res, 405, { error: 'Method not allowed' }, corsOrigin);
    return true;
  }

  if (isAvatarsBridgeRoute) {
    const port = getLocalServerPort(serverCtx.server);
    const useHttp = Boolean(serverCtx.useHttp);
    const discovered = discoverNativeAvatarApi(parsedUrl.searchParams.get('refresh') === '1');
    const hdrUser = String(req.headers['x-management-username'] || '').trim();
    const hdrPass = String(req.headers['x-management-password'] || '');
    const incomingCookie = String(req.headers.cookie || '').trim();

    const incomingHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();

    if (req.method === 'GET') {
      void (async () => {
        try {
          let sessionCookie = mergeCookieHeaders(cachedManagementSessionCookie, incomingCookie);
          let nativeAuthHeader = '';
          let loginDiagnostics = [];
          let loginServerError = '';

          // Fast path for Bharat Heritage Live: auto-authenticate via server-config.json / SITE_PASSWORD
          // and return exact live avatar list from /kiosk/api/guides
          const bhlSession = await obtainBharatHeritageManagementSession({
            port,
            useHttp,
            cookieHeader: sessionCookie,
            username: hdrUser,
            password: hdrPass,
            incomingHost,
          });
          if (bhlSession.ok) {
            sessionCookie = bhlSession.cookie;
            const guidesRes = await fetchBharatHeritageGuides({ port, useHttp, cookieHeader: sessionCookie });
            if (guidesRes.ok) {
              sendJson(
                res,
                200,
                {
                  ok: true,
                  pluginVersion: PLUGIN_VERSION,
                  avatars: guidesRes.avatars,
                  count: guidesRes.avatars.length,
                  needsManagementLogin: !bhlSession.managementPassword,
                  discovered: {
                    listPath: '/kiosk/api/guides',
                    createPath: '/management/api/avatars/prepare',
                    mode: 'bharat-heritage-draft-api',
                    supportsDirectDraft: true,
                    supportsDirectUpdate: true,
                  },
                },
                corsOrigin
              );
              return;
            }
          }

          // First verify whether an already-active management session cookie works right away
          let sessionAlreadyValid = bhlSession.ok;
          if (!sessionAlreadyValid && sessionCookie) {
            const quickCheck = await fetchLiveManagementAvatarsHtml({
              port,
              useHttp,
              cookieHeader: sessionCookie,
              nativeAuthHeader: '',
            });
            if (quickCheck.ok) {
              sessionAlreadyValid = true;
              if (quickCheck.setCookie) {
                sessionCookie = mergeCookieHeaders(sessionCookie, quickCheck.setCookie);
                cachedManagementSessionCookie = sessionCookie;
              }
            } else if (quickCheck.needsManagementLogin) {
              cachedManagementSessionCookie = '';
              sessionCookie = incomingCookie;
            }
          }

          if (!sessionAlreadyValid && hdrPass) {
            const loginRes = await tryNativeManagementLogin({
              port,
              useHttp,
              discovered,
              loginPaths: discovered.loginPaths,
              username: hdrUser,
              password: hdrPass,
              incomingHost,
            });
            loginDiagnostics = loginRes.diagnostics || [];
            loginServerError = loginRes.serverError || '';
            if (loginRes.ok) {
              if (loginRes.cookie) {
                sessionCookie = mergeCookieHeaders(sessionCookie, loginRes.cookie);
                cachedManagementSessionCookie = sessionCookie;
              }
              if (loginRes.authHeader) nativeAuthHeader = loginRes.authHeader;
            }
          }

          let listRes = await queryNativeAvatarsList({
            port,
            useHttp,
            discovered,
            cookieHeader: sessionCookie,
            nativeAuthHeader,
          });
          if (!listRes.ok && listRes.needsManagementLogin && !hdrPass) {
            const loginRes = await tryNativeManagementLogin({
              port,
              useHttp,
              discovered,
              loginPaths: discovered.loginPaths,
              username: hdrUser,
              password: hdrPass,
              incomingHost,
            });
            loginDiagnostics = loginRes.diagnostics || loginDiagnostics;
            loginServerError = loginRes.serverError || loginServerError;
            if (loginRes.ok) {
              if (loginRes.cookie) sessionCookie = mergeCookieHeaders(sessionCookie, loginRes.cookie);
              if (loginRes.authHeader) nativeAuthHeader = loginRes.authHeader;
              listRes = await queryNativeAvatarsList({
                port,
                useHttp,
                discovered,
                cookieHeader: sessionCookie,
                nativeAuthHeader,
              });
            }
          }

          if (!listRes.ok) {
            const srvMsg = loginServerError ? ` (${loginServerError})` : '';
            const diagSuffix =
              hdrPass && loginDiagnostics.length > 0 ? ` [${loginDiagnostics.slice(0, 10).join(' ; ')}]` : '';
            sendJson(
              res,
              listRes.needsManagementLogin ? 401 : 502,
              {
                ok: false,
                pluginVersion: PLUGIN_VERSION,
                needsManagementLogin: Boolean(listRes.needsManagementLogin),
                error: listRes.needsManagementLogin
                  ? hdrPass
                    ? `Management login failed${srvMsg}.${diagSuffix}`
                    : 'Sign in with your /management password to connect to /management/avatars.'
                  : `Could not reach native avatars list (HTTP ${listRes.statusCode || 0}).`,
                loginDiagnostics: hdrPass ? loginDiagnostics : undefined,
                discovered: {
                  listPath: discovered.listPath,
                  createPath: discovered.createPath,
                  fields: discovered.fields,
                  sourceFilesMatched: discovered.sourceFilesMatched,
                },
              },
              corsOrigin
            );
            return;
          }

          // Also check whether /management/avatars itself requires a separate management session
          // (e.g., if GET /api/avatars is public for the kiosk while POST /management/avatars needs login)
          let managementAuthReady = sessionAlreadyValid || listRes.mode === 'html';
          if (!managementAuthReady) {
            const mgmtCheck = await fetchLiveManagementAvatarsHtml({
              port,
              useHttp,
              cookieHeader: sessionCookie,
              nativeAuthHeader,
              incomingHost,
            });
            if (mgmtCheck.ok) {
              managementAuthReady = true;
            } else if (mgmtCheck.needsManagementLogin && !hdrPass) {
              const autoLogin = await tryNativeManagementLogin({
                port,
                useHttp,
                discovered,
                loginPaths: discovered.loginPaths,
                username: hdrUser,
                password: hdrPass,
                incomingHost,
              });
              loginDiagnostics = autoLogin.diagnostics || loginDiagnostics;
              loginServerError = autoLogin.serverError || loginServerError;
              if (autoLogin.ok) {
                if (autoLogin.cookie) {
                  sessionCookie = mergeCookieHeaders(sessionCookie, autoLogin.cookie);
                  cachedManagementSessionCookie = sessionCookie;
                }
                managementAuthReady = true;
              }
            } else if (!mgmtCheck.ok) {
              loginDiagnostics.push(
                `mgmtCheck->${mgmtCheck.statusCode || 0}${mgmtCheck.location ? `->${mgmtCheck.location}` : ''}${mgmtCheck.reason ? `(${mgmtCheck.reason})` : ''}`
              );
            }
          }

          const srvMsg = loginServerError ? ` (${loginServerError})` : '';
          const diagSuffix =
            !managementAuthReady && loginDiagnostics.length > 0
              ? ` [${loginDiagnostics.slice(0, 10).join(' ; ')}]`
              : '';

          sendJson(
            res,
            200,
            {
              ok: true,
              pluginVersion: PLUGIN_VERSION,
              avatars: listRes.avatars,
              count: listRes.avatars.length,
              needsManagementLogin: !managementAuthReady,
              loginError:
                !managementAuthReady && hdrPass
                  ? `Management login failed${srvMsg}.${diagSuffix}`
                  : undefined,
              loginDiagnostics: !managementAuthReady && hdrPass ? loginDiagnostics : undefined,
              discovered: {
                listPath: listRes.listPath,
                createPath: (listRes.formInfo && listRes.formInfo.action) || discovered.createPath,
                fields: {
                  ...discovered.fields,
                  ...((listRes.formInfo && listRes.formInfo.fields) || {}),
                },
                sourceFilesMatched: discovered.sourceFilesMatched,
              },
            },
            corsOrigin
          );
        } catch (err) {
          sendJson(
            res,
            500,
            {
              ok: false,
              error: err instanceof Error ? err.message : 'Unable to query native /management/avatars.',
            },
            corsOrigin
          );
        }
      })();
      return true;
    }

    if (req.method === 'POST') {
      void (async () => {
        const tempDir = path.join(os.tmpdir(), `hhh-avatar-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
        try {
          const { fields: inFields, files: inFiles } = await parseMultipartStreamToDisk(req, tempDir);
          const avatarName = String(inFields.name || '').trim();
          const description = String(inFields.description || '').trim();
          const systemPrompt = String(inFields.systemPrompt || '').trim();

          if (!avatarName || !systemPrompt) {
            sendJson(res, 400, { ok: false, error: 'Avatar name and system prompt are required.' }, corsOrigin);
            return;
          }
          if (!inFiles.listeningVideo || !inFiles.speakingVideo) {
            sendJson(res, 400, { ok: false, error: 'Listening video and speaking video are required.' }, corsOrigin);
            return;
          }
          validateUploadedAvatarFiles(inFiles);

          const formUser = String(inFields.managementUsername || hdrUser || '').trim();
          const formPass = String(inFields.managementPassword || hdrPass || '');
          let sessionCookie = mergeCookieHeaders(cachedManagementSessionCookie, incomingCookie);
          let nativeAuthHeader = '';
          let loginDiagnostics = [];
          let loginServerError = '';

          const effectiveHost = cachedManagementHost || incomingHost;
          const effectiveUserAgent = cachedManagementUserAgent || String(req.headers['user-agent'] || '').trim();

          // Primary path: Bharat Heritage Live's native 4-step draft creation API
          // (POST /management/api/avatars/prepare -> PUT image -> PUT videos -> POST finalize)
          const bhlSession = await obtainBharatHeritageManagementSession({
            port,
            useHttp,
            cookieHeader: sessionCookie,
            username: formUser,
            password: formPass,
            incomingHost: effectiveHost,
          });
          if (bhlSession.ok && bhlSession.managementPassword) {
            const draftRes = await createAvatarViaBharatHeritageDraftApi({
              port,
              useHttp,
              cookieHeader: bhlSession.cookie,
              managementPassword: bhlSession.managementPassword,
              incomingHost: effectiveHost,
              avatarName,
              description,
              systemPrompt,
              files: inFiles,
            });
            if (!draftRes.notSupported) {
              if (!draftRes.ok) {
                sendJson(
                  res,
                  draftRes.needsManagementLogin ? 401 : draftRes.statusCode >= 400 && draftRes.statusCode < 600 ? draftRes.statusCode : 502,
                  {
                    ok: false,
                    pluginVersion: PLUGIN_VERSION,
                    needsManagementLogin: Boolean(draftRes.needsManagementLogin),
                    error: draftRes.error || 'Unable to create avatar in /management/avatars.',
                  },
                  corsOrigin
                );
                return;
              }
              const verifyGuides = await fetchBharatHeritageGuides({
                port,
                useHttp,
                cookieHeader: bhlSession.cookie,
              });
              const verified = verifyGuides.ok
                ? verifyGuides.avatars.some((item) => item && item.id === draftRes.avatarId)
                : true;
              sendJson(
                res,
                201,
                {
                  ok: true,
                  created: true,
                  verified,
                  pluginVersion: PLUGIN_VERSION,
                  endpoint: '/management/api/avatar-drafts/finalize',
                  avatarId: draftRes.avatarId,
                  avatar: draftRes.avatar,
                  avatarsCount: verifyGuides.ok ? verifyGuides.avatars.length : null,
                },
                corsOrigin
              );
              return;
            }
          }

          // Fallback: generic HTML multipart form discovery for non-BHL servers
          let livePage = sessionCookie
            ? await fetchLiveManagementAvatarsHtml({
                port,
                useHttp,
                cookieHeader: sessionCookie,
                nativeAuthHeader,
                incomingHost: effectiveHost,
                userAgent: effectiveUserAgent,
              })
            : { ok: false, needsManagementLogin: true, reason: 'noCookie' };

          if (!livePage.ok && livePage.needsManagementLogin) {
            cachedManagementSessionCookie = '';
            sessionCookie = incomingCookie;
            const loginRes = await tryNativeManagementLogin({
              port,
              useHttp,
              discovered,
              loginPaths: discovered.loginPaths,
              username: formUser,
              password: formPass,
              incomingHost: effectiveHost,
            });
            loginDiagnostics = loginRes.diagnostics || [];
            loginServerError = loginRes.serverError || '';
            if (loginRes.ok) {
              if (loginRes.cookie) {
                sessionCookie = mergeCookieHeaders(sessionCookie, loginRes.cookie);
                cachedManagementSessionCookie = sessionCookie;
              }
              if (loginRes.authHeader) nativeAuthHeader = loginRes.authHeader;
              livePage = await fetchLiveManagementAvatarsHtml({
                port,
                useHttp,
                cookieHeader: sessionCookie,
                nativeAuthHeader,
                incomingHost: effectiveHost,
                userAgent: effectiveUserAgent,
              });
            }
          }
          if (livePage.needsManagementLogin) {
            const srvMsg = loginServerError ? ` (${loginServerError})` : '';
            const stageInfo = `stage=livePage(${livePage.statusCode || 0}:${livePage.reason || 'auth'}${livePage.location ? `->${livePage.location}` : ''},cookies=${describeCookieKeys(sessionCookie)})`;
            const diagSuffix =
              formPass && loginDiagnostics.length > 0
                ? ` [${stageInfo} ; ${loginDiagnostics.slice(0, 8).join(' ; ')}]`
                : ` [${stageInfo}]`;
            sendJson(
              res,
              401,
              {
                ok: false,
                pluginVersion: PLUGIN_VERSION,
                needsManagementLogin: true,
                location: livePage.location || '/management/login',
                loginDiagnostics: formPass ? loginDiagnostics : [stageInfo],
                error: formPass
                  ? `Management login failed${srvMsg}.${diagSuffix}`
                  : `Sign in with your /management password to create this avatar in /management/avatars.${diagSuffix}`,
              },
              corsOrigin
            );
            return;
          }
          if (livePage.setCookie) {
            sessionCookie = mergeCookieHeaders(sessionCookie, livePage.setCookie);
          }

          const liveForm = livePage.ok ? livePage.formInfo : null;
          const fMap = {
            ...discovered.fields,
            ...(liveForm && liveForm.fields ? liveForm.fields : {}),
          };
          const hiddenFields =
            (liveForm && liveForm.hiddenFields && liveForm.hiddenFields.length > 0
              ? liveForm.hiddenFields
              : discovered.hiddenFields) || [];

          const textParts = [
            ...hiddenFields.map((h) => ({ name: h.name, value: h.value })),
            { name: fMap.name, value: avatarName },
            { name: fMap.description, value: description },
            { name: fMap.systemPrompt, value: systemPrompt },
          ];
          const fileParts = [];
          if (inFiles.staticImage) {
            fileParts.push({
              name: fMap.staticImage,
              filePath: inFiles.staticImage.filePath,
              filename: inFiles.staticImage.filename || 'portrait.png',
              contentType: inFiles.staticImage.contentType || 'image/png',
            });
          }
          if (inFiles.introVideo) {
            fileParts.push({
              name: fMap.introVideo,
              filePath: inFiles.introVideo.filePath,
              filename: inFiles.introVideo.filename || 'intro.mp4',
              contentType: inFiles.introVideo.contentType || 'video/mp4',
            });
          }
          fileParts.push({
            name: fMap.listeningVideo,
            filePath: inFiles.listeningVideo.filePath,
            filename: inFiles.listeningVideo.filename || 'listening.mp4',
            contentType: inFiles.listeningVideo.contentType || 'video/mp4',
          });
          fileParts.push({
            name: fMap.speakingVideo,
            filePath: inFiles.speakingVideo.filePath,
            filename: inFiles.speakingVideo.filename || 'speaking.mp4',
            contentType: inFiles.speakingVideo.contentType || 'video/mp4',
          });

          const candidateCreatePaths = [
            ...(liveForm && liveForm.action ? [liveForm.action] : []),
            ...discovered.createPaths,
          ].filter((v, i, a) => v && a.indexOf(v) === i);

          let nativeResp = null;
          let usedCreatePath = candidateCreatePaths[0] || '/management/avatars';
          const postHostAttempts = [
            ...(effectiveHost ? [effectiveHost] : []),
            `127.0.0.1:${port}`,
          ].filter((v, i, a) => v && a.indexOf(v) === i);

          for (const candidatePath of candidateCreatePaths) {
            usedCreatePath = candidatePath;
            let resp = null;
            for (const attemptHost of postHostAttempts) {
              resp = await streamMultipartToLocalServer({
                port,
                useHttp,
                reqPath: candidatePath,
                cookieHeader: sessionCookie,
                nativeAuthHeader,
                incomingHost: attemptHost === `127.0.0.1:${port}` ? '' : attemptHost,
                userAgent: effectiveUserAgent,
                csrfToken: livePage.csrfToken || '',
                textParts,
                fileParts,
              });
              const isAuthBounce =
                resp.statusCode === 401 ||
                resp.statusCode === 403 ||
                (resp.statusCode >= 300 &&
                  resp.statusCode < 400 &&
                  isAuthRedirectLocation(resp.headers && resp.headers.location));
              if (!isAuthBounce) break;
            }
            nativeResp = resp;
            if (resp.statusCode === 404 || resp.statusCode === 405) {
              continue;
            }
            break;
          }

          if (!nativeResp) {
            sendJson(res, 502, { ok: false, error: 'Could not reach native avatar creation endpoint.' }, corsOrigin);
            return;
          }

          if (nativeResp.headers && nativeResp.headers['set-cookie']) {
            sessionCookie = mergeCookieHeaders(sessionCookie, nativeResp.headers['set-cookie']);
          }

          if (nativeResp.statusCode === 401 || nativeResp.statusCode === 403) {
            const detail =
              (nativeResp.json && (nativeResp.json.error || nativeResp.json.message)) ||
              stripHtmlTags(nativeResp.rawText).slice(0, 140);
            sendJson(
              res,
              401,
              {
                ok: false,
                pluginVersion: PLUGIN_VERSION,
                needsManagementLogin: true,
                error: `Management login required to create an avatar in /management/avatars. [stage=post(${usedCreatePath}->${nativeResp.statusCode}${detail ? `:${detail}` : ''},cookies=${describeCookieKeys(sessionCookie)})]`,
                endpoint: usedCreatePath,
              },
              corsOrigin
            );
            return;
          }

          // Handle 301/302/303/307/308 redirects cleanly (SSR HTML forms use 303 See Other for both login gates and PRG success!)
          let followedHtml = '';
          let redirectLocation = '';
          if (nativeResp.statusCode >= 300 && nativeResp.statusCode < 400) {
            redirectLocation = String(nativeResp.headers.location || '').trim();
            if (isAuthRedirectLocation(redirectLocation)) {
              const srvMsg = loginServerError ? ` (${loginServerError})` : '';
              const stageInfo = `stage=post(${usedCreatePath}->${nativeResp.statusCode}:${redirectLocation},formAction=${(liveForm && liveForm.action) || 'none'},cookies=${describeCookieKeys(sessionCookie)})`;
              const diagSuffix =
                formPass && loginDiagnostics.length > 0
                  ? ` [${stageInfo} ; ${loginDiagnostics.slice(0, 8).join(' ; ')}]`
                  : ` [${stageInfo}]`;
              sendJson(
                res,
                401,
                {
                  ok: false,
                  pluginVersion: PLUGIN_VERSION,
                  needsManagementLogin: true,
                  location: redirectLocation,
                  endpoint: usedCreatePath,
                  loginDiagnostics: formPass ? loginDiagnostics : [stageInfo],
                  error: formPass
                    ? `Management login failed${srvMsg}.${diagSuffix}`
                    : `Sign in with your /management password to create this avatar in /management/avatars.${diagSuffix}`,
                },
                corsOrigin
              );
              return;
            }

            const queryErr = extractRedirectQueryError(redirectLocation);
            if (queryErr) {
              sendJson(
                res,
                400,
                {
                  ok: false,
                  error: queryErr,
                  location: redirectLocation,
                  endpoint: usedCreatePath,
                  fieldsUsed: fMap,
                },
                corsOrigin
              );
              return;
            }

            // Follow the PRG redirect (GET) to inspect any flash message or confirm the avatar was created
            const followPath = resolveRelativePath(redirectLocation, '/management/avatars') || '/management/avatars';
            try {
              const followResp = await localHttpsRequest({
                port,
                useHttp,
                method: 'GET',
                reqPath: followPath,
                headers: {
                  Accept: 'text/html,application/json,*/*',
                  ...(effectiveHost && effectiveHost !== `127.0.0.1:${port}`
                    ? { Host: effectiveHost, 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': effectiveHost }
                    : {}),
                  ...(effectiveUserAgent ? { 'User-Agent': effectiveUserAgent } : {}),
                  ...(sessionCookie ? { Cookie: sessionCookie } : {}),
                  ...(nativeAuthHeader ? { Authorization: nativeAuthHeader } : {}),
                },
                timeoutMs: 20000,
              });
              if (
                followResp.statusCode === 401 ||
                followResp.statusCode === 403 ||
                (followResp.statusCode >= 300 && followResp.statusCode < 400 && isAuthRedirectLocation(followResp.headers.location)) ||
                isLoginPageHtml(followResp.rawText)
              ) {
                sendJson(
                  res,
                  401,
                  {
                    ok: false,
                    pluginVersion: PLUGIN_VERSION,
                    needsManagementLogin: true,
                    location: redirectLocation,
                    endpoint: usedCreatePath,
                    error: `Sign in with your /management password to create this avatar in /management/avatars. [stage=follow(${followPath}->${followResp.statusCode}${followResp.headers.location ? `:${followResp.headers.location}` : ''},cookies=${describeCookieKeys(sessionCookie)})]`,
                  },
                  corsOrigin
                );
                return;
              }
              followedHtml = followResp.rawText || '';
            } catch {
              // Proceed to read-back verification below
            }
          } else if (nativeResp.statusCode < 200 || nativeResp.statusCode >= 300) {
            const detail =
              (nativeResp.json && (nativeResp.json.error || nativeResp.json.message)) ||
              extractErrorFromManagementHtml(nativeResp.rawText) ||
              stripHtmlTags(nativeResp.rawText).slice(0, 260) ||
              `Native ${usedCreatePath} returned HTTP ${nativeResp.statusCode}`;
            sendJson(
              res,
              nativeResp.statusCode >= 400 && nativeResp.statusCode < 600 ? nativeResp.statusCode : 502,
              {
                ok: false,
                error: detail,
                endpoint: usedCreatePath,
                fieldsUsed: fMap,
              },
              corsOrigin
            );
            return;
          }

          // Strict read-back verification against the real /management/avatars list (JSON or HTML)
          const verifyRes = await queryNativeAvatarsList({
            port,
            useHttp,
            discovered,
            cookieHeader: sessionCookie,
            nativeAuthHeader,
          });
          const targetLower = avatarName.toLowerCase();
          let matchedAvatar = verifyRes.ok
            ? verifyRes.avatars.find((item) => {
                if (!item || typeof item !== 'object') return false;
                const candidateName = String(item.name || item.avatarName || item.displayName || '')
                  .trim()
                  .toLowerCase();
                return candidateName === targetLower;
              }) || null
            : null;

          const verifiedInHtml =
            Boolean(matchedAvatar) ||
            (verifyRes.ok && verifyRes.mode === 'html' && htmlContainsAvatarName(verifyRes.html, avatarName)) ||
            (followedHtml && htmlContainsAvatarName(followedHtml, avatarName));

          if (verifiedInHtml && !matchedAvatar) {
            matchedAvatar = { name: avatarName };
          }

          if (!verifiedInHtml) {
            const inlineErr =
              extractErrorFromManagementHtml(followedHtml) ||
              (verifyRes.mode === 'html' ? extractErrorFromManagementHtml(verifyRes.html) : '');
            if (inlineErr) {
              sendJson(
                res,
                400,
                {
                  ok: false,
                  error: inlineErr,
                  location: redirectLocation || undefined,
                  endpoint: usedCreatePath,
                  fieldsUsed: fMap,
                },
                corsOrigin
              );
              return;
            }
            if (redirectLocation) {
              sendJson(
                res,
                422,
                {
                  ok: false,
                  error: `Native ${usedCreatePath} redirected (HTTP ${nativeResp.statusCode} → ${redirectLocation}), but "${avatarName}" did not appear in /management/avatars. Check field mapping or /management logs.`,
                  location: redirectLocation,
                  endpoint: usedCreatePath,
                  fieldsUsed: fMap,
                },
                corsOrigin
              );
              return;
            }
          }

          sendJson(
            res,
            200,
            {
              ok: true,
              verified: Boolean(verifiedInHtml),
              location: redirectLocation || undefined,
              avatarsCount: verifyRes.ok ? verifyRes.avatars.length : null,
              avatar: matchedAvatar || (nativeResp.json && (nativeResp.json.avatar || nativeResp.json)) || { name: avatarName },
              endpoint: usedCreatePath,
            },
            corsOrigin
          );
        } catch (err) {
          sendJson(
            res,
            500,
            {
              ok: false,
              error: err instanceof Error ? err.message : 'Unable to create avatar in /management/avatars.',
            },
            corsOrigin
          );
        } finally {
          try {
            fs.rmSync(tempDir, { recursive: true, force: true });
          } catch {}
        }
      })();
      return true;
    }

    sendJson(res, 405, { error: 'Method not allowed' }, corsOrigin);
    return true;
  }

  if (isCapabilitiesRoute) {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' }, corsOrigin);
      return true;
    }
    const forceRefresh = parsedUrl.searchParams.get('refresh') === '1';
    void probeMonitorCapabilities(forceRefresh).then((caps) => {
      sendJson(res, 200, caps, corsOrigin);
    });
    return true;
  }

  // Reboot route
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' }, corsOrigin);
    return true;
  }

  void (async () => {
    const body = await readJsonBodyLimited(req);
    const rawTarget = typeof body.target === 'string' ? body.target.trim().toLowerCase() : 'all';
    const target =
      rawTarget === 'hologram' || rawTarget === 'kiosk' || rawTarget === 'all' ? rawTarget : 'all';

    let kioskResult = { ok: true, detail: 'Skipped' };
    if (target === 'all' || target === 'kiosk') {
      kioskResult = await triggerKioskReboot();
    }

    const willRebootHologram = target === 'all' || target === 'hologram';
    sendJson(
      res,
      200,
      {
        ok: true,
        target,
        kiosk: kioskResult,
        hologram: willRebootHologram
          ? { ok: true, detail: 'Hologram rebooting in 2s' }
          : { ok: true, detail: 'Skipped' },
      },
      corsOrigin
    );

    if (willRebootHologram) {
      setTimeout(() => {
        execFile('/usr/bin/sudo', ['-n', '/sbin/reboot'], (err) => {
          if (err) {
            console.error('[live-monitor] Hologram reboot failed (check sudoers):', err.message);
          }
        });
      }, 1500);
    }
  })();

  return true;
}

// ============================================================================
// Bharat Heritage Live: Studio Evening Temple UI & 3D World Sync Middleware
// ============================================================================

const ALLOWED_TEMPLE_ASSETS = {
  'world.js': 'application/javascript; charset=utf-8',
  'world.mjs': 'application/javascript; charset=utf-8',
  'temple-world.js': 'application/javascript; charset=utf-8',
  'studio-world.js': 'application/javascript; charset=utf-8',
  'corridor.jpg': 'image/jpeg',
  'gateway.webp': 'image/webp',
  'gopuram.webp': 'image/webp',
  'lamp.webp': 'image/webp',
  'niche.jpg': 'image/jpeg',
  'sanctum.webp': 'image/webp',
};

function getThemeSyncVersion() {
  let version = 1;
  for (const p of [THEME_SYNC_CSS_PATH, THEME_SYNC_OVERRIDE_JS_PATH]) {
    try {
      const m = Math.floor(fs.statSync(p).mtimeMs);
      if (m > version) version = m;
    } catch {
      // Ignore missing optional file
    }
  }
  return String(version);
}

function getThemeSyncHeadTags() {
  const version = getThemeSyncVersion();
  const cssTag = `<link rel="stylesheet" href="/theme/studio-temple-sync.css?v=${version}" data-studio-temple-sync="1" />`;
  const jsTag = fs.existsSync(THEME_SYNC_OVERRIDE_JS_PATH)
    ? `\n  <script type="module" src="/theme/studio-temple-override.js?v=${version}" data-studio-temple-override="1"></script>`
    : '';
  return `${cssTag}${jsTag}`;
}

function serveNoStoreFile(req, res, filePath, contentType) {
  if (!fs.existsSync(filePath)) return false;
  try {
    const fileBuf = fs.readFileSync(filePath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': String(fileBuf.length),
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : fileBuf);
    return true;
  } catch {
    return false;
  }
}

function handleTempleThemeSyncAsset(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;

  let parsedUrl;
  try {
    parsedUrl = new URL(req.url || '/', 'https://localhost');
  } catch {
    return false;
  }

  const pathname = parsedUrl.pathname;
  if (pathname.startsWith('/management/') || pathname.startsWith('/api/')) {
    return false;
  }

  if (pathname === '/theme/avatar-catalog-state') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    });
    res.end(
      JSON.stringify({
        ok: true,
        version: catalogMutationVersion,
        pluginVersion: PLUGIN_VERSION,
      })
    );
    return true;
  }

  if (
    pathname === '/theme/studio-temple-sync.css' ||
    pathname.endsWith('/studio-temple-sync.css')
  ) {
    return serveNoStoreFile(req, res, THEME_SYNC_CSS_PATH, 'text/css; charset=utf-8');
  }

  if (
    pathname === '/theme/studio-temple-override.js' ||
    pathname.endsWith('/studio-temple-override.js')
  ) {
    return serveNoStoreFile(
      req,
      res,
      THEME_SYNC_OVERRIDE_JS_PATH,
      'application/javascript; charset=utf-8'
    );
  }

  if (
    pathname === '/theme/studio-world.js' ||
    pathname.endsWith('/studio-world.js')
  ) {
    return serveNoStoreFile(
      req,
      res,
      path.join(THEME_SYNC_TEMPLE_DIR, 'world.js'),
      'application/javascript; charset=utf-8'
    );
  }

  if (pathname.startsWith('/theme/studio-world-assets/')) {
    const baseName = path.posix.basename(pathname);
    const mimeType = ALLOWED_TEMPLE_ASSETS[baseName];
    if (mimeType) {
      return serveNoStoreFile(req, res, path.join(THEME_SYNC_TEMPLE_DIR, baseName), mimeType);
    }
    return false;
  }

  // Match updated 3D temple world.js and textures regardless of route prefix
  const baseName = path.posix.basename(pathname);
  const mimeType = ALLOWED_TEMPLE_ASSETS[baseName];
  if (mimeType) {
    const mappedName =
      baseName === 'world.mjs' ||
      baseName === 'temple-world.js' ||
      baseName === 'studio-world.js'
        ? 'world.js'
        : baseName;
    return serveNoStoreFile(req, res, path.join(THEME_SYNC_TEMPLE_DIR, mappedName), mimeType);
  }

  // Never allow stale 304 caching on /theme/*, /kiosk/* scripts/CSS, or avatar portrait images
  const isAvatarPortraitPath =
    (pathname.startsWith('/avatars/') || pathname.includes('avatar-image')) &&
    (/\.(png|jpe?g|webp)$/i.test(pathname) || /\/(?:image|avatar-image|portrait)$/i.test(pathname));
  if (
    isAvatarPortraitPath ||
    ((pathname.startsWith('/theme/') || pathname.startsWith('/kiosk/') || pathname.startsWith('/temple/')) &&
      /\.(js|mjs|css)$/i.test(pathname))
  ) {
    delete req.headers['if-none-match'];
    delete req.headers['if-modified-since'];
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
  }

  return false;
}

function wrapHtmlResponseForTempleTheme(req, res) {
  if (req.method !== 'GET') return;
  if (!fs.existsSync(THEME_SYNC_CSS_PATH)) return;

  let pathname = '/';
  try {
    pathname = new URL(req.url || '/', 'https://localhost').pathname;
  } catch {
    return;
  }
  if (pathname.startsWith('/management/') || pathname.startsWith('/api/')) return;
  if (/\.(js|mjs|css|png|jpg|jpeg|webp|svg|ico|woff2?|ttf|mp4|webm|mp3|wav|json|map)$/i.test(pathname)) {
    return;
  }

  delete req.headers['if-none-match'];
  delete req.headers['if-modified-since'];
  delete req.headers['accept-encoding'];

  const origWriteHead = res.writeHead.bind(res);
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);

  let buffering = false;
  let headStatusCode = 200;
  let headStatusMessage;
  let headHeaders = null;
  const chunks = [];

  function shouldBufferFromHeaders(headersObj) {
    const getHeaderVal = (name) => {
      if (headersObj && typeof headersObj === 'object') {
        for (const k of Object.keys(headersObj)) {
          if (k.toLowerCase() === name) return String(headersObj[k] || '');
        }
      }
      const existing = res.getHeader(name);
      return existing ? String(existing) : '';
    };
    const ct = getHeaderVal('content-type').toLowerCase();
    const ce = getHeaderVal('content-encoding').toLowerCase();
    return ct.includes('text/html') && !ce;
  }

  res.writeHead = function patchedWriteHead(statusCode, statusMessage, headers) {
    let hdrs = headers;
    let msg = statusMessage;
    if (typeof statusMessage === 'object' && statusMessage !== null) {
      hdrs = statusMessage;
      msg = undefined;
    }
    if (statusCode === 200 && shouldBufferFromHeaders(hdrs)) {
      buffering = true;
      headStatusCode = statusCode;
      headStatusMessage = msg;
      headHeaders = hdrs ? { ...hdrs } : null;
      return res;
    }
    return origWriteHead(statusCode, statusMessage, headers);
  };

  res.write = function patchedWrite(chunk, encoding, cb) {
    if (!buffering && !res.headersSent && shouldBufferFromHeaders(null)) {
      buffering = true;
      headStatusCode = res.statusCode || 200;
    }
    if (buffering) {
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8'));
      }
      if (typeof encoding === 'function') encoding();
      else if (typeof cb === 'function') cb();
      return true;
    }
    return origWrite(chunk, encoding, cb);
  };

  res.end = function patchedEnd(chunk, encoding, cb) {
    if (!buffering && !res.headersSent && shouldBufferFromHeaders(null)) {
      buffering = true;
      headStatusCode = res.statusCode || 200;
    }
    if (!buffering) {
      return origEnd(chunk, encoding, cb);
    }

    if (chunk && typeof chunk !== 'function') {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8'));
    }

    const headTags = getThemeSyncHeadTags();
    let html = Buffer.concat(chunks).toString('utf8');
    // Remove any previously injected sync tags to keep injection cleanly idempotent
    html = html
      .replace(/<link[^>]*data-studio-temple-sync="1"[^>]*>\s*/gi, '')
      .replace(/<script[^>]*data-studio-temple-override="1"[^>]*><\/script>\s*/gi, '');

    if (/<\/head>/i.test(html)) {
      html = html.replace(/<\/head>/i, `  ${headTags}\n</head>`);
    } else {
      html = `${headTags}\n${html}`;
    }

    const outBuf = Buffer.from(html, 'utf8');
    res.removeHeader('content-length');
    res.removeHeader('Content-Length');
    res.removeHeader('etag');
    res.removeHeader('ETag');
    res.removeHeader('last-modified');
    res.removeHeader('Last-Modified');

    if (headHeaders) {
      for (const key of Object.keys(headHeaders)) {
        const lower = key.toLowerCase();
        if (lower === 'content-length' || lower === 'etag' || lower === 'last-modified') {
          delete headHeaders[key];
        }
      }
      headHeaders['Content-Length'] = String(outBuf.length);
      headHeaders['Cache-Control'] = 'no-store, no-cache, must-revalidate';
      headHeaders['Pragma'] = 'no-cache';
      if (headStatusMessage !== undefined) {
        origWriteHead(headStatusCode, headStatusMessage, headHeaders);
      } else {
        origWriteHead(headStatusCode, headHeaders);
      }
    } else {
      res.setHeader('Content-Length', String(outBuf.length));
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      origWriteHead(headStatusCode);
    }

    const doneCb = typeof chunk === 'function' ? chunk : typeof encoding === 'function' ? encoding : cb;
    return origEnd(outBuf, doneCb);
  };
}

function observeManagementSession(req, isAuthorizedRequest) {
  try {
    const pathname = new URL(req.url || '/', 'https://localhost').pathname;
    if (pathname.startsWith('/management/monitor/')) return;
    if (/^\/(?:management\/)?logout\b/i.test(pathname)) {
      cachedManagementSessionCookie = '';
      cachedManagementHost = '';
      cachedManagementUserAgent = '';
      return;
    }
    if (
      pathname.startsWith('/management') &&
      req.headers.cookie &&
      typeof isAuthorizedRequest === 'function' &&
      isAuthorizedRequest(req)
    ) {
      cachedManagementSessionCookie = String(req.headers.cookie).trim();
      const observedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
      if (observedHost && !/^127\.0\.0\.1(?::|$)/i.test(observedHost)) {
        cachedManagementHost = observedHost;
      }
      const observedUa = String(req.headers['user-agent'] || '').trim();
      if (observedUa) {
        cachedManagementUserAgent = observedUa;
      }
    }
  } catch {
    // Ignore URL parse errors
  }
}

function wrapServerWithTempleTheme(server, handleExtraRequest, isAuthorizedRequest) {
  if (!server || typeof server.listeners !== 'function') return;
  const existingRequestListeners = server.listeners('request').slice();
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    observeManagementSession(req, isAuthorizedRequest);
    if (typeof handleExtraRequest === 'function' && handleExtraRequest(req, res)) {
      return;
    }
    if (handleTempleThemeSyncAsset(req, res)) {
      return;
    }
    wrapHtmlResponseForTempleTheme(req, res);
    for (const listener of existingRequestListeners) {
      listener.call(server, req, res);
    }
  });
}

// ============================================================================
// Main Attach Entry Point
// ============================================================================

function attachKioskMonitor({ httpsServer, httpServer, isAuthorizedRequest }) {
  const wsProxy = httpProxy.createProxyServer({
    ws: true,
    changeOrigin: false,
    xfwd: false,
  });

  const audioBridge = createAudioBridge();
  const videoBridge = createLowLatencyVideoBridge();
  const inputBridge = createInstantInputBridge();

  wsProxy.on('open', (proxySocket) => {
    if (proxySocket && typeof proxySocket.setNoDelay === 'function') {
      proxySocket.setNoDelay(true);
    }
  });

  wsProxy.on('error', (err, _req, resOrSocket) => {
    console.error('[live-monitor] WebSocket proxy error:', err.message);
    if (resOrSocket && typeof resOrSocket.destroy === 'function') {
      try {
        resOrSocket.destroy();
      } catch {
        // Ignore cleanup errors
      }
    }
  });

  // Disable Node's default 5-minute requestTimeout so large video uploads over Tailscale never abort mid-stream
  if (httpsServer && typeof httpsServer.requestTimeout === 'number') {
    httpsServer.requestTimeout = 0;
  }
  if (httpServer && typeof httpServer.requestTimeout === 'number') {
    httpServer.requestTimeout = 0;
  }

  wrapServerWithTempleTheme(
    httpsServer,
    (req, res) =>
      handleMonitorHttpRequest(req, res, isAuthorizedRequest, { server: httpsServer, useHttp: false }),
    isAuthorizedRequest
  );

  // If the host app also passes a plain HTTP server (e.g. for local LAN Kiosk), sync it too
  if (httpServer && httpServer !== httpsServer) {
    wrapServerWithTempleTheme(
      httpServer,
      (req, res) =>
        handleMonitorHttpRequest(req, res, isAuthorizedRequest, { server: httpServer, useHttp: true }),
      isAuthorizedRequest
    );
  }

  httpsServer.on('upgrade', (req, socket, head) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', 'https://localhost');
    } catch {
      return;
    }

    const pathname = parsedUrl.pathname;
    const isAudioOut = pathname === '/management/monitor/audio-out';
    const isAudioIn = pathname === '/management/monitor/audio-in';
    const isHologramVideo = pathname === '/management/monitor/hologram-video';
    const isKioskVideo = pathname === '/management/monitor/kiosk-video';
    const isKioskInput = pathname === '/management/monitor/kiosk-input';
    const vncTarget = resolveVncUpstreamTarget(pathname);

    if (!isAudioOut && !isAudioIn && !isHologramVideo && !isKioskVideo && !isKioskInput && !vncTarget) {
      return;
    }

    if (!isAllowedOrigin(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const providedToken = parsedUrl.searchParams.get('token') || '';
    if (!isTokenOrSessionAuthorized(req, providedToken, isAuthorizedRequest)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (typeof socket.setNoDelay === 'function') {
      socket.setNoDelay(true);
    }

    if (isAudioOut) {
      audioBridge.handleAudioOut(req, socket, head);
      return;
    }

    if (isAudioIn) {
      audioBridge.handleAudioIn(req, socket, head);
      return;
    }

    if (isHologramVideo) {
      videoBridge.handleHologramVideo(req, socket, head);
      return;
    }

    if (isKioskVideo) {
      videoBridge.handleKioskVideo(req, socket, head);
      return;
    }

    if (isKioskInput) {
      inputBridge.handleKioskInput(req, socket, head);
      return;
    }

    req.url = '/websockify';
    wsProxy.ws(req, socket, head, { target: vncTarget });
  });
}

module.exports = { attachKioskMonitor };
