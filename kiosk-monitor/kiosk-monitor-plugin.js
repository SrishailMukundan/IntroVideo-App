/**
 * Drop-in Dual Live Monitor WebSocket proxy + Authenticated Remote Reboot + Two-Way Audio Bridge
 * for raw Node.js httpsServer:
 *   /userdata/projects/BharatHeritageLive/BharatHeritageLive/software/server.js (teamhd, port 8443)
 *
 * Zero extra npm dependencies beyond existing `http-proxy`, attaches cleanly to `httpsServer`
 * and reuses `getManagementSession(req)` plus KIOSK_MONITOR_TOKEN + ALLOWED_MONITOR_ORIGINS.
 *
 * Endpoints:
 *   - WS  /management/monitor/hologram   (alias: /management/monitor/websockify) -> 127.0.0.1:6080 (teamhd :0)
 *   - WS  /management/monitor/kiosk      -> 127.0.0.1:6081 (SSH tunnel -> hhh_kiosk@10.10.42.49 :0)
 *   - WS  /management/monitor/audio-out  -> Live PCM (24kHz s16le mono) from Hologram default speaker monitor
 *   - WS  /management/monitor/audio-in   -> Live PCM (24kHz s16le mono) from browser mic -> Hologram virtual mic sink
 *   - POST /management/monitor/reboot    -> Authenticated remote reboot of Kiosk Pi (10.10.42.49) & teamhd
 */

const crypto = require('crypto');
const fs = require('fs');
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
    .map((item) => item.trim().toLowerCase())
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

function sendWsBinary(socket, pcmBuf) {
  if (!socket || socket.destroyed || !socket.writable) return;
  // Drop stale audio frames if client network is backed up so playback never accumulates lag
  if (socket.writableLength > 192 * 1024) return;
  try {
    socket.write(encodeWsFrame(0x02, pcmBuf));
  } catch {
    // Ignore socket write races
  }
}

function acceptRawWebSocket(req, socket, head, { onBinary, onClose }) {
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
    headers['Vary'] = 'Origin';
  }
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(payload));
}

function handleMonitorHttpRequest(req, res, isAuthorizedRequest) {
  let parsedUrl;
  try {
    parsedUrl = new URL(req.url || '/', 'https://localhost');
  } catch {
    return false;
  }

  if (parsedUrl.pathname !== '/management/monitor/reboot') {
    return false;
  }

  const originHeader = String(req.headers.origin || '');
  const originOk = isAllowedOrigin(req);

  if (req.method === 'OPTIONS') {
    if (!originOk) {
      res.writeHead(403, { 'Cache-Control': 'no-store' });
      res.end();
      return true;
    }
    res.writeHead(204, {
      'Access-Control-Allow-Origin': originHeader,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Private-Network': 'true',
      'Access-Control-Max-Age': '600',
      Vary: 'Origin',
    });
    res.end();
    return true;
  }

  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' }, originOk ? originHeader : '');
    return true;
  }

  if (!originOk) {
    sendJson(res, 403, { error: 'Origin not allowed' }, '');
    return true;
  }

  const authHeader = String(req.headers.authorization || '');
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!isTokenOrSessionAuthorized(req, bearerToken, isAuthorizedRequest)) {
    sendJson(res, 401, { error: 'Unauthorized' }, originHeader);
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
      originHeader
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

const THEME_SYNC_DIR = path.join(__dirname, 'bharat-heritage-live-theme');
const THEME_SYNC_CSS_PATH = path.join(THEME_SYNC_DIR, 'temple-ui-sync.css');
const THEME_SYNC_OVERRIDE_JS_PATH = path.join(THEME_SYNC_DIR, 'studio-temple-override.js');
const THEME_SYNC_TEMPLE_DIR = path.join(THEME_SYNC_DIR, 'temple');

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

  // Never allow stale 304 caching on /theme/* or /kiosk/* scripts & stylesheets
  if (
    (pathname.startsWith('/theme/') || pathname.startsWith('/kiosk/') || pathname.startsWith('/temple/')) &&
    /\.(js|mjs|css)$/i.test(pathname)
  ) {
    delete req.headers['if-none-match'];
    delete req.headers['if-modified-since'];
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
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

function wrapServerWithTempleTheme(server, handleExtraRequest) {
  if (!server || typeof server.listeners !== 'function') return;
  const existingRequestListeners = server.listeners('request').slice();
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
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

  wrapServerWithTempleTheme(httpsServer, (req, res) =>
    handleMonitorHttpRequest(req, res, isAuthorizedRequest)
  );

  // If the host app also passes a plain HTTP server (e.g. for local LAN Kiosk), sync it too
  if (httpServer && httpServer !== httpsServer) {
    wrapServerWithTempleTheme(httpServer);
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
    const vncTarget = resolveVncUpstreamTarget(pathname);

    if (!isAudioOut && !isAudioIn && !vncTarget) return;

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

    if (isAudioOut) {
      audioBridge.handleAudioOut(req, socket, head);
      return;
    }

    if (isAudioIn) {
      audioBridge.handleAudioIn(req, socket, head);
      return;
    }

    req.url = '/websockify';
    wsProxy.ws(req, socket, head, { target: vncTarget });
  });
}

module.exports = { attachKioskMonitor };
