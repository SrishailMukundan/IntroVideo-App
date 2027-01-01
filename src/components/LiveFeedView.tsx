import React, { useCallback, useEffect, useRef, useState } from 'react';
import { User } from 'firebase/auth';
import {
  doc,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  setDoc,
  Timestamp,
} from 'firebase/firestore';
import RFB from '@novnc/novnc';
import {
  Check,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  Loader2,
  Lock,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  MousePointerClick,
  PlugZap,
  Power,
  PowerOff,
  RefreshCw,
  Settings2,
  Volume2,
  VolumeX,
  WifiOff,
  X,
  Zap,
} from 'lucide-react';
import { db, handleFirestoreError, OperationType } from '../firebase';
import { STUDIO_ID } from '../types';

interface LiveFeedViewProps {
  user: User;
  actorName: string;
  isCoreAdmin: boolean;
  isOwner: boolean;
}

type FeedStatus = 'IDLE' | 'CONNECTING' | 'CONNECTED' | 'ERROR';
type FeedKey = 'hologram' | 'kiosk';
type KioskRatioPref = '16:9' | '16:10' | '9:16';
type HoloBoxPowerState = 'checking' | 'online' | 'powered_off' | 'offline_browser';

interface HoloBoxProbeResult {
  powerState: HoloBoxPowerState;
  title: string;
  hint: string;
}

interface ControlLockSnapshot {
  active: boolean;
  controllerUid: string;
  controllerName: string;
  sessionId: string;
  updatedAtMs: number | null;
}

interface StreamCapabilities {
  ok: boolean;
  pluginVersion: string;
  hologramVideo: boolean;
  kioskVideo: boolean;
  kioskDirectInput: boolean;
  kioskReachable?: boolean;
}

const DEFAULT_TAILSCALE_HOST = 'hhhhologram.tailc77a60.ts.net:8444';
const LIVE_FEED_SETTINGS_PATH = `studios/${STUDIO_ID}/settings/live_feed`;
const CONTROL_LEASE_MS = 45_000;
const CONTROL_HEARTBEAT_MS = 20_000;
const AUDIO_SAMPLE_RATE = 24000;
const EXPECTED_STREAM_PLUGIN_VERSION = '2027-01-01-stream-v13';

const FMP4_MIME_CANDIDATES = [
  'video/mp4; codecs="avc1.42E01F"',
  'video/mp4; codecs="avc1.42E01E"',
  'video/mp4; codecs="avc1.4D401F"',
  'video/mp4; codecs="avc1.64001F"',
];

function pickSupportedFmp4Mime(): string {
  if (typeof window === 'undefined' || typeof MediaSource === 'undefined') return '';
  for (const mime of FMP4_MIME_CANDIDATES) {
    try {
      if (MediaSource.isTypeSupported(mime)) return mime;
    } catch {
      // Ignore unsupported probe
    }
  }
  return '';
}

const KEY_TO_X11_SYM: Record<string, string> = {
  Enter: 'Return',
  Backspace: 'BackSpace',
  Tab: 'Tab',
  Escape: 'Escape',
  Delete: 'Delete',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'Page_Up',
  PageDown: 'Page_Down',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  ' ': 'space',
  '-': 'minus',
  '_': 'underscore',
  '=': 'equal',
  '+': 'plus',
  '.': 'period',
  ',': 'comma',
  '/': 'slash',
  '?': 'question',
  ':': 'colon',
  ';': 'semicolon',
  '@': 'at',
  '!': 'exclam',
  '#': 'numbersign',
  '$': 'dollar',
  '%': 'percent',
  '&': 'ampersand',
  '*': 'asterisk',
  '(': 'parenleft',
  ')': 'parenright',
  '[': 'bracketleft',
  ']': 'bracketright',
  '{': 'braceleft',
  '}': 'braceright',
  '"': 'quotedbl',
  "'": 'apostrophe',
  '\\': 'backslash',
  '|': 'bar',
  Shift: 'Shift_L',
  Control: 'Control_L',
  Alt: 'Alt_L',
};

function domKeyToX11KeySym(key: string): string {
  if (KEY_TO_X11_SYM[key]) return KEY_TO_X11_SYM[key];
  if (key.length === 1 && /^[a-zA-Z0-9]$/.test(key)) return key;
  if (/^F([1-9]|1[0-2])$/.test(key)) return key;
  return '';
}

function computeNormalizedPointer(
  clientX: number,
  clientY: number,
  el: HTMLElement,
  mediaWidth: number,
  mediaHeight: number
): { nx: number; ny: number } | null {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  let renderW = rect.width;
  let renderH = rect.height;
  let offsetX = 0;
  let offsetY = 0;

  if (mediaWidth > 0 && mediaHeight > 0) {
    const mediaAr = mediaWidth / mediaHeight;
    const boxAr = rect.width / rect.height;
    if (boxAr > mediaAr) {
      renderW = rect.height * mediaAr;
      offsetX = (rect.width - renderW) / 2;
    } else {
      renderH = rect.width / mediaAr;
      offsetY = (rect.height - renderH) / 2;
    }
  }

  const nx = Math.max(0, Math.min(1, (clientX - rect.left - offsetX) / renderW));
  const ny = Math.max(0, Math.min(1, (clientY - rect.top - offsetY) / renderH));
  return { nx, ny };
}

async function fetchStreamCapabilities(
  host: string,
  token: string,
  forceRefresh = false
): Promise<StreamCapabilities | null> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 3500);
  try {
    const url = buildHttpEndpointUrl(
      host,
      `/management/monitor/capabilities${forceRefresh ? '?refresh=1' : ''}`
    );
    const headers: Record<string, string> = {};
    if (token.trim()) {
      headers.Authorization = `Bearer ${token.trim()}`;
    }
    const res = await fetch(url, {
      method: 'GET',
      cache: 'no-store',
      headers,
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as Partial<StreamCapabilities> | null;
    if (!data || !data.ok) return null;
    return {
      ok: true,
      pluginVersion: String(data.pluginVersion || ''),
      hologramVideo: Boolean(data.hologramVideo),
      kioskVideo: Boolean(data.kioskVideo),
      kioskDirectInput: Boolean(data.kioskDirectInput),
      kioskReachable: data.kioskReachable,
    };
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

const MIC_WORKLET_CODE = `
class HhhMicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buf = new Float32Array(2048);
    this._offset = 0;
  }
  process(inputs) {
    const channels = inputs[0];
    if (channels && channels.length && channels[0] && channels[0].length) {
      const chCount = channels.length;
      const frameLen = channels[0].length;
      let i = 0;
      while (i < frameLen) {
        const space = this._buf.length - this._offset;
        const copy = Math.min(space, frameLen - i);
        if (chCount === 1) {
          this._buf.set(channels[0].subarray(i, i + copy), this._offset);
        } else {
          const inv = 1 / chCount;
          for (let j = 0; j < copy; j++) {
            let sum = 0;
            for (let c = 0; c < chCount; c++) {
              sum += channels[c][i + j] || 0;
            }
            this._buf[this._offset + j] = sum * inv;
          }
        }
        this._offset += copy;
        i += copy;
        if (this._offset >= this._buf.length) {
          const out = this._buf;
          this._buf = new Float32Array(2048);
          this._offset = 0;
          this.port.postMessage(out, [out.buffer]);
        }
      }
    }
    return true;
  }
}
registerProcessor('hhh-mic-processor', HhhMicProcessor);
`;

function createTabSessionId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  const ts = Date.now().toString(36);
  return `tab_${ts}_${rand}`.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
}

function sanitizeHostInput(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^wss?:\/\//i, '')
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '');
  return (cleaned || DEFAULT_TAILSCALE_HOST).slice(0, 160);
}

function buildStreamWsUrl(host: string, path: string, token: string): string {
  const safeHost = sanitizeHostInput(host);
  const isLocal =
    safeHost.startsWith('localhost') || safeHost.startsWith('127.0.0.1');
  const proto = isLocal ? 'ws:' : 'wss:';
  const url = new URL(`${proto}//${safeHost}${path}`);
  if (token.trim()) {
    url.searchParams.set('token', token.trim());
  }
  return url.toString();
}

function buildHttpEndpointUrl(host: string, path: string): string {
  const safeHost = sanitizeHostInput(host);
  const isLocal =
    safeHost.startsWith('localhost') || safeHost.startsWith('127.0.0.1');
  return `${isLocal ? 'http:' : 'https:'}//${safeHost}${path}`;
}

function downsampleToInt16(
  input: Float32Array,
  inputRate: number,
  outputRate: number
): Int16Array<ArrayBuffer> {
  if (inputRate === outputRate) {
    const out = new Int16Array(new ArrayBuffer(input.length * 2));
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const ratio = inputRate / outputRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(new ArrayBuffer(outLen * 2));
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input[idx] ?? 0;
    const s1 = input[Math.min(idx + 1, input.length - 1)] ?? s0;
    const sample = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
    out[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return out;
}

async function probeHoloBoxPower(
  host: string,
  hasToken: boolean
): Promise<HoloBoxProbeResult> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return {
      powerState: 'offline_browser',
      title: 'No Internet',
      hint: 'Your device appears offline. Check your internet connection.',
    };
  }

  const probeUrl = buildHttpEndpointUrl(host, '/management/login');
  const controller = new AbortController();
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  let timedOut = false;
  const timeout = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 3500);

  try {
    await fetch(probeUrl, { mode: 'no-cors', cache: 'no-store', signal: controller.signal });
    const originLabel =
      typeof window !== 'undefined' ? window.location.origin : '';
    return {
      powerState: 'online',
      title: 'Stream Rejected',
      hint: hasToken
        ? `HoloBox is on, but stream was rejected (${originLabel}). Check Monitor Token or allowed origins.`
        : 'HoloBox is on. Owner needs to save Monitor Token once in ⚙',
    };
  } catch {
    const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt;
    const isTimeout = timedOut || elapsed >= 2800;
    return {
      powerState: 'powered_off',
      title: 'HoloBox Powered Off',
      hint: isTimeout
        ? 'The HoloBox is not responding — it appears to be powered off. Turn it on physically, or check Tailscale if it is already on.'
        : 'The HoloBox is not responding. Make sure it is powered on physically (and Tailscale is connected).',
    };
  } finally {
    window.clearTimeout(timeout);
  }
}

function computePaneBoxStyle(
  feedKey: FeedKey,
  aspectRatio: number,
  isFullscreen: boolean
): React.CSSProperties {
  if (isFullscreen) {
    return { width: '100vw', height: '100vh' };
  }

  const safeAr = Number.isFinite(aspectRatio) && aspectRatio > 0.25 && aspectRatio < 4
    ? aspectRatio
    : feedKey === 'hologram'
      ? 9 / 16
      : 16 / 9;

  const isPortrait = safeAr < 1;

  if (feedKey === 'hologram') {
    if (isPortrait) {
      return {
        height: 'min(82vh, 840px)',
        width: `calc(min(82vh, 840px) * ${safeAr.toFixed(4)})`,
        maxWidth: '92vw',
      };
    }
    return {
      width: 'min(62vw, 940px)',
      height: `calc(min(62vw, 940px) / ${safeAr.toFixed(4)})`,
      maxHeight: '80vh',
    };
  }

  if (isPortrait) {
    return {
      height: 'min(62vh, 560px)',
      width: `calc(min(62vh, 560px) * ${safeAr.toFixed(4)})`,
      maxWidth: '88vw',
    };
  }
  return {
    width: 'min(32vw, 440px)',
    height: `calc(min(32vw, 440px) / ${safeAr.toFixed(4)})`,
    maxHeight: '58vh',
  };
}

interface ScreenStreamPaneProps {
  label: string;
  feedKey: FeedKey;
  host: string;
  wsUrl: string;
  videoWsUrl?: string;
  inputWsUrl?: string;
  preferVideo?: boolean;
  useDirectInput?: boolean;
  hasToken: boolean;
  active: boolean;
  controlEnabled: boolean;
  reconnectEpoch: number;
  defaultAspectRatio: number;
  otherPaneConnected: boolean;
  holoBoxPowerState: HoloBoxPowerState;
  onStatusChange: (status: FeedStatus) => void;
  onPowerProbeResult: (result: HoloBoxProbeResult) => void;
  onRequestConnect: () => void;
}

const ScreenStreamPane: React.FC<ScreenStreamPaneProps> = ({
  label,
  feedKey,
  host,
  wsUrl,
  videoWsUrl,
  inputWsUrl,
  preferVideo = false,
  useDirectInput = false,
  hasToken,
  active,
  controlEnabled,
  reconnectEpoch,
  defaultAspectRatio,
  otherPaneConnected,
  holoBoxPowerState,
  onStatusChange,
  onPowerProbeResult,
  onRequestConnect,
}) => {
  const [status, setStatus] = useState<FeedStatus>('IDLE');
  const [errorTitle, setErrorTitle] = useState<string>('');
  const [hint, setHint] = useState<string>('');
  const [liveAspectRatio, setLiveAspectRatio] = useState<number>(defaultAspectRatio);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [activeTransport, setActiveTransport] = useState<'video' | 'vnc'>('vnc');
  const [directInputReady, setDirectInputReady] = useState<boolean>(false);
  const [tapRipple, setTapRipple] = useState<{ x: number; y: number; id: number } | null>(null);

  const frameRef = useRef<HTMLDivElement | null>(null);
  const canvasHostRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const rfbRef = useRef<RFB | null>(null);
  const videoWsRef = useRef<WebSocket | null>(null);
  const videoObjectUrlRef = useRef<string | null>(null);
  const videoChaserTimerRef = useRef<number | null>(null);
  const videoFallbackTimerRef = useRef<number | null>(null);
  const inputWsRef = useRef<WebSocket | null>(null);
  const lastMoveSentRef = useRef<number>(0);
  const isPointerDownRef = useRef<boolean>(false);

  const controlEnabledRef = useRef<boolean>(controlEnabled);
  const directInputReadyRef = useRef<boolean>(false);
  const otherPaneConnectedRef = useRef<boolean>(otherPaneConnected);
  const onStatusChangeRef = useRef(onStatusChange);
  const onPowerProbeResultRef = useRef(onPowerProbeResult);
  const everConnectedRef = useRef<boolean>(false);
  const manualStopRef = useRef<boolean>(false);
  const unmountedRef = useRef<boolean>(false);
  const streamSessionIdRef = useRef<number>(0);

  const syncRfbInputMode = useCallback(() => {
    if (!rfbRef.current) return;
    // When direct X11/XTest input channel is live, bypass slow VNC pointer pipeline
    const useVncInput = controlEnabledRef.current && !directInputReadyRef.current;
    rfbRef.current.viewOnly = !useVncInput;
    rfbRef.current.showDotCursor = useVncInput;
  }, []);

  useEffect(() => {
    controlEnabledRef.current = controlEnabled;
    syncRfbInputMode();
  }, [controlEnabled, syncRfbInputMode]);

  useEffect(() => {
    directInputReadyRef.current = directInputReady;
    syncRfbInputMode();
  }, [directInputReady, syncRfbInputMode]);

  useEffect(() => {
    otherPaneConnectedRef.current = otherPaneConnected;
  }, [otherPaneConnected]);

  useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  }, [onStatusChange]);

  useEffect(() => {
    onPowerProbeResultRef.current = onPowerProbeResult;
  }, [onPowerProbeResult]);

  useEffect(() => {
    onStatusChangeRef.current(status);
  }, [status]);

  useEffect(() => {
    setLiveAspectRatio(defaultAspectRatio);
  }, [defaultAspectRatio]);

  useEffect(() => {
    const t = window.setTimeout(() => {
      window.dispatchEvent(new Event('resize'));
    }, 60);
    return () => window.clearTimeout(t);
  }, [liveAspectRatio, isFullscreen]);

  useEffect(() => {
    if (!tapRipple) return;
    const t = window.setTimeout(() => setTapRipple(null), 350);
    return () => window.clearTimeout(t);
  }, [tapRipple]);

  // Dedicated instant (<30ms) direct Kiosk input WebSocket when controlling Kiosk
  useEffect(() => {
    if (!active || !controlEnabled || !useDirectInput || !inputWsUrl || feedKey !== 'kiosk') {
      if (inputWsRef.current) {
        try {
          inputWsRef.current.close();
        } catch {
          // Ignore
        }
        inputWsRef.current = null;
      }
      setDirectInputReady(false);
      return;
    }

    let cancelled = false;
    let reconnectTimer: number | null = null;

    const connectInput = () => {
      if (cancelled) return;
      try {
        const ws = new WebSocket(inputWsUrl);
        inputWsRef.current = ws;

        ws.onopen = () => {
          if (cancelled || inputWsRef.current !== ws) {
            ws.close();
            return;
          }
          // Wait for explicit { t: 'ready' } from the remote XTest worker before bypassing VNC input
        };

        ws.onmessage = (ev) => {
          if (typeof ev.data !== 'string') return;
          try {
            const msg = JSON.parse(ev.data) as { t?: string; width?: number; height?: number };
            if (msg.t === 'ready') {
              setDirectInputReady(true);
              if (msg.width && msg.height) {
                const ar = msg.width / msg.height;
                if (Number.isFinite(ar) && ar > 0.25 && ar < 4) {
                  setLiveAspectRatio(ar);
                }
              }
            } else if (msg.t === 'unavailable') {
              setDirectInputReady(false);
            }
          } catch {
            // Ignore malformed status frame
          }
        };

        ws.onclose = () => {
          if (inputWsRef.current === ws) {
            inputWsRef.current = null;
          }
          if (!cancelled) {
            setDirectInputReady(false);
            reconnectTimer = window.setTimeout(connectInput, 1500);
          }
        };

        ws.onerror = () => {
          // Triggers onclose
        };
      } catch {
        setDirectInputReady(false);
      }
    };

    connectInput();

    return () => {
      cancelled = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      if (inputWsRef.current) {
        try {
          inputWsRef.current.close();
        } catch {
          // Ignore
        }
        inputWsRef.current = null;
      }
      setDirectInputReady(false);
    };
  }, [active, controlEnabled, feedKey, inputWsUrl, useDirectInput, reconnectEpoch]);

  const sendDirectInput = useCallback((payload: Record<string, unknown>) => {
    const ws = inputWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }, []);

  const teardownVideo = useCallback(() => {
    if (videoChaserTimerRef.current !== null) {
      window.clearInterval(videoChaserTimerRef.current);
      videoChaserTimerRef.current = null;
    }
    if (videoFallbackTimerRef.current !== null) {
      window.clearTimeout(videoFallbackTimerRef.current);
      videoFallbackTimerRef.current = null;
    }
    if (videoWsRef.current) {
      try {
        videoWsRef.current.onopen = null;
        videoWsRef.current.onmessage = null;
        videoWsRef.current.onerror = null;
        videoWsRef.current.onclose = null;
        videoWsRef.current.close();
      } catch {
        // Ignore
      }
      videoWsRef.current = null;
    }
    if (videoRef.current) {
      try {
        videoRef.current.pause();
        videoRef.current.removeAttribute('src');
        videoRef.current.load();
      } catch {
        // Ignore
      }
    }
    if (videoObjectUrlRef.current) {
      try {
        URL.revokeObjectURL(videoObjectUrlRef.current);
      } catch {
        // Ignore
      }
      videoObjectUrlRef.current = null;
    }
  }, []);

  const teardownVnc = useCallback(() => {
    if (rfbRef.current) {
      try {
        rfbRef.current.disconnect();
      } catch {
        // Ignore teardown errors
      }
      rfbRef.current = null;
    }
    if (canvasHostRef.current) {
      canvasHostRef.current.replaceChildren();
    }
  }, []);

  const teardown = useCallback(() => {
    teardownVideo();
    teardownVnc();
  }, [teardownVideo, teardownVnc]);

  const syncCanvasAspect = useCallback(() => {
    const canvas = canvasHostRef.current?.querySelector('canvas');
    if (canvas && canvas.width > 0 && canvas.height > 0) {
      const measured = canvas.width / canvas.height;
      if (Number.isFinite(measured) && measured > 0.25 && measured < 4) {
        setLiveAspectRatio(measured);
      }
    }
  }, []);

  const startVncStream = useCallback(
    (sessionId: number) => {
      if (unmountedRef.current || streamSessionIdRef.current !== sessionId || !canvasHostRef.current) {
        return;
      }
      teardownVideo();
      teardownVnc();
      setActiveTransport('vnc');

      try {
        const rfb = new RFB(canvasHostRef.current, wsUrl, { shared: true });
        rfb.scaleViewport = true;
        rfb.resizeSession = false;
        rfb.clipViewport = false;
        const useVncInput = controlEnabledRef.current && !directInputReadyRef.current;
        rfb.viewOnly = !useVncInput;
        rfb.showDotCursor = useVncInput;
        rfb.background = '#050403';
        // Level 0 avoids heavy ARM zlib CPU stalls for much snappier frame delivery
        rfb.qualityLevel = feedKey === 'hologram' ? 3 : 5;
        rfb.compressionLevel = 0;

        rfb.addEventListener('connect', () => {
          if (unmountedRef.current || streamSessionIdRef.current !== sessionId) return;
          everConnectedRef.current = true;
          setErrorTitle('');
          setHint('');
          setStatus('CONNECTED');
          window.setTimeout(syncCanvasAspect, 150);
          window.setTimeout(syncCanvasAspect, 700);
          window.setTimeout(() => window.dispatchEvent(new Event('resize')), 800);
        });

        rfb.addEventListener('desktopname', () => {
          if (!unmountedRef.current && streamSessionIdRef.current === sessionId) {
            window.setTimeout(syncCanvasAspect, 100);
          }
        });

        rfb.addEventListener('disconnect', () => {
          if (unmountedRef.current || streamSessionIdRef.current !== sessionId) return;
          rfbRef.current = null;
          if (manualStopRef.current) {
            setStatus('IDLE');
            setErrorTitle('');
            setHint('');
            return;
          }
          setStatus('ERROR');
          if (feedKey === 'kiosk' && otherPaneConnectedRef.current) {
            setErrorTitle('Kiosk Offline');
            setHint('HoloBox is on, but the Kiosk display is not responding. Click to retry.');
            return;
          }
          setErrorTitle(everConnectedRef.current ? 'Disconnected' : 'Checking HoloBox...');
          setHint(
            everConnectedRef.current
              ? 'Checking if the HoloBox is still powered on...'
              : 'Checking if the HoloBox is powered on...'
          );
          void probeHoloBoxPower(host, hasToken).then((result) => {
            if (unmountedRef.current || manualStopRef.current || streamSessionIdRef.current !== sessionId) {
              return;
            }
            onPowerProbeResultRef.current(result);
            if (result.powerState === 'online' && everConnectedRef.current) {
              setErrorTitle('Disconnected');
              setHint('HoloBox is on, but the stream dropped. Click to reconnect.');
            } else {
              setErrorTitle(result.title);
              setHint(result.hint);
            }
          });
        });

        rfbRef.current = rfb;
      } catch {
        setStatus('ERROR');
        setErrorTitle('Stream Error');
        setHint('Unable to start stream');
      }
    },
    [feedKey, hasToken, host, syncCanvasAspect, teardownVideo, teardownVnc, wsUrl]
  );

  const startVideoStream = useCallback(
    (sessionId: number, url: string, mime: string) => {
      if (unmountedRef.current || streamSessionIdRef.current !== sessionId) return;
      teardownVnc();
      teardownVideo();
      setActiveTransport('video');

      const videoEl = videoRef.current;
      if (!videoEl) {
        startVncStream(sessionId);
        return;
      }

      const mediaSource = new MediaSource();
      const objUrl = URL.createObjectURL(mediaSource);
      videoObjectUrlRef.current = objUrl;
      videoEl.src = objUrl;
      videoEl.muted = true;
      videoEl.playsInline = true;

      let sourceBuffer: SourceBuffer | null = null;
      const chunkQueue: ArrayBuffer[] = [];
      let receivedFirstFrame = false;
      let fellBack = false;

      const fallbackToVnc = () => {
        if (fellBack || unmountedRef.current || manualStopRef.current || streamSessionIdRef.current !== sessionId) {
          return;
        }
        fellBack = true;
        teardownVideo();
        startVncStream(sessionId);
      };

      const chaseLiveEdge = () => {
        if (!videoEl || !videoEl.buffered || videoEl.buffered.length === 0) return;
        const end = videoEl.buffered.end(videoEl.buffered.length - 1);
        const lag = end - videoEl.currentTime;
        if (lag > 0.30) {
          try {
            videoEl.currentTime = Math.max(0, end - 0.05);
            videoEl.playbackRate = 1.0;
          } catch {
            // Ignore seek race
          }
        } else if (lag > 0.14) {
          videoEl.playbackRate = 1.08;
        } else if (lag <= 0.08 && videoEl.playbackRate !== 1.0) {
          videoEl.playbackRate = 1.0;
        }
      };

      const flushQueue = () => {
        if (!sourceBuffer || sourceBuffer.updating || mediaSource.readyState !== 'open') return;
        // Trim older buffer so memory never grows over long sessions
        if (videoEl.currentTime > 6 && videoEl.buffered.length > 0) {
          const start = videoEl.buffered.start(0);
          const trimTo = videoEl.currentTime - 2.5;
          if (trimTo - start > 2) {
            try {
              sourceBuffer.remove(start, trimTo);
              return;
            } catch {
              // Ignore trim errors
            }
          }
        }
        if (chunkQueue.length === 0) return;
        // If queue grows large due to tab backgrounding, keep only recent chunks
        if (chunkQueue.length > 60) {
          chunkQueue.splice(0, chunkQueue.length - 10);
        }
        const next = chunkQueue.shift();
        if (!next) return;
        try {
          sourceBuffer.appendBuffer(next);
        } catch {
          fallbackToVnc();
        }
      };

      const onVideoReady = () => {
        if (unmountedRef.current || streamSessionIdRef.current !== sessionId) return;
        if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
          const measured = videoEl.videoWidth / videoEl.videoHeight;
          if (Number.isFinite(measured) && measured > 0.25 && measured < 4) {
            setLiveAspectRatio(measured);
          }
        }
        if (!receivedFirstFrame) {
          receivedFirstFrame = true;
          everConnectedRef.current = true;
          if (videoFallbackTimerRef.current !== null) {
            window.clearTimeout(videoFallbackTimerRef.current);
            videoFallbackTimerRef.current = null;
          }
          setErrorTitle('');
          setHint('');
          setStatus('CONNECTED');
        }
        void videoEl.play().catch(() => {
          // Muted autoplay should succeed; ignore transient abort
        });
      };

      videoEl.onloadedmetadata = onVideoReady;
      videoEl.onresize = onVideoReady;
      videoEl.oncanplay = onVideoReady;

      // If no video frame arrives within 5s, automatically fall back to tuned VNC
      videoFallbackTimerRef.current = window.setTimeout(() => {
        if (!receivedFirstFrame) {
          fallbackToVnc();
        }
      }, 5000);

      videoChaserTimerRef.current = window.setInterval(chaseLiveEdge, 200);

      mediaSource.addEventListener('sourceopen', () => {
        if (unmountedRef.current || streamSessionIdRef.current !== sessionId || fellBack) return;
        try {
          sourceBuffer = mediaSource.addSourceBuffer(mime);
          sourceBuffer.mode = 'segments';
          sourceBuffer.addEventListener('updateend', () => {
            chaseLiveEdge();
            flushQueue();
          });
        } catch {
          fallbackToVnc();
          return;
        }

        try {
          const ws = new WebSocket(url);
          ws.binaryType = 'arraybuffer';
          videoWsRef.current = ws;

          ws.onmessage = (ev) => {
            if (unmountedRef.current || streamSessionIdRef.current !== sessionId || fellBack) return;
            if (typeof ev.data === 'string') {
              try {
                const msg = JSON.parse(ev.data) as { t?: string };
                if (msg.t === 'error') {
                  fallbackToVnc();
                }
              } catch {
                // Ignore
              }
              return;
            }
            if (ev.data instanceof ArrayBuffer && ev.data.byteLength > 0) {
              chunkQueue.push(ev.data);
              flushQueue();
            }
          };

          ws.onerror = () => {
            if (!receivedFirstFrame) {
              fallbackToVnc();
            }
          };

          ws.onclose = () => {
            if (unmountedRef.current || manualStopRef.current || streamSessionIdRef.current !== sessionId || fellBack) {
              return;
            }
            if (!receivedFirstFrame) {
              fallbackToVnc();
              return;
            }
            setStatus('ERROR');
            setErrorTitle('Disconnected');
            setHint('Stream dropped. Click to reconnect.');
          };
        } catch {
          fallbackToVnc();
        }
      });
    },
    [startVncStream, teardownVideo, teardownVnc]
  );

  const startStream = useCallback(() => {
    if (unmountedRef.current) return;
    const sessionId = ++streamSessionIdRef.current;
    manualStopRef.current = false;
    everConnectedRef.current = false;
    teardown();
    setErrorTitle('');
    setHint('');
    setStatus('CONNECTING');

    const mime = preferVideo && videoWsUrl ? pickSupportedFmp4Mime() : '';
    if (preferVideo && videoWsUrl && mime) {
      startVideoStream(sessionId, videoWsUrl, mime);
    } else {
      startVncStream(sessionId);
    }
  }, [preferVideo, startVideoStream, startVncStream, teardown, videoWsUrl]);

  useEffect(() => {
    unmountedRef.current = false;
    if (active) {
      startStream();
    } else {
      streamSessionIdRef.current += 1;
      manualStopRef.current = true;
      teardown();
      setStatus('IDLE');
      setErrorTitle('');
      setHint('');
    }
    return () => {
      unmountedRef.current = true;
      streamSessionIdRef.current += 1;
      manualStopRef.current = true;
      teardown();
    };
  }, [active, reconnectEpoch, startStream, teardown]);

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(document.fullscreenElement === frameRef.current);
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const toggleFullscreen = async () => {
    const el = frameRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement === el) {
        await document.exitFullscreen();
      } else {
        await el.requestFullscreen();
      }
    } catch {
      // Ignore fullscreen denial
    }
  };

  const showDirectInputOverlay =
    feedKey === 'kiosk' &&
    status === 'CONNECTED' &&
    controlEnabled &&
    directInputReady;

  const getPointerCoords = (e: React.PointerEvent<HTMLDivElement> | React.WheelEvent<HTMLDivElement>) => {
    const videoEl = videoRef.current;
    const canvasEl = canvasHostRef.current?.querySelector('canvas');
    const mediaW =
      activeTransport === 'video'
        ? videoEl?.videoWidth || 0
        : canvasEl?.width || 0;
    const mediaH =
      activeTransport === 'video'
        ? videoEl?.videoHeight || 0
        : canvasEl?.height || 0;
    return computeNormalizedPointer(e.clientX, e.clientY, e.currentTarget, mediaW, mediaH);
  };

  const handleDirectPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!showDirectInputOverlay) return;
    e.preventDefault();
    e.currentTarget.focus();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore capture error
    }
    isPointerDownRef.current = true;
    const coords = getPointerCoords(e);
    if (!coords) return;
    const btn = e.button === 2 ? 3 : e.button === 1 ? 2 : 1;
    sendDirectInput({ t: 'down', nx: coords.nx, ny: coords.ny, b: btn });
    const rect = e.currentTarget.getBoundingClientRect();
    setTapRipple({ x: e.clientX - rect.left, y: e.clientY - rect.top, id: Date.now() });
  };

  const handleDirectPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!showDirectInputOverlay || !isPointerDownRef.current) return;
    const now = performance.now();
    if (now - lastMoveSentRef.current < 24) return;
    lastMoveSentRef.current = now;
    const coords = getPointerCoords(e);
    if (!coords) return;
    sendDirectInput({ t: 'move', nx: coords.nx, ny: coords.ny });
  };

  const handleDirectPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!showDirectInputOverlay) return;
    e.preventDefault();
    isPointerDownRef.current = false;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore
    }
    const coords = getPointerCoords(e);
    if (!coords) return;
    const btn = e.button === 2 ? 3 : e.button === 1 ? 2 : 1;
    sendDirectInput({ t: 'up', nx: coords.nx, ny: coords.ny, b: btn });
  };

  const handleDirectWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!showDirectInputOverlay) return;
    e.preventDefault();
    const coords = getPointerCoords(e);
    if (!coords) return;
    sendDirectInput({ t: 'wheel', nx: coords.nx, ny: coords.ny, dir: e.deltaY >= 0 ? 1 : -1 });
  };

  const handleDirectKey = (e: React.KeyboardEvent<HTMLDivElement>, down: boolean) => {
    if (!showDirectInputOverlay) return;
    const sym = domKeyToX11KeySym(e.key);
    if (!sym) return;
    e.preventDefault();
    sendDirectInput({ t: 'key', sym, down });
  };

  const dotClass =
    status === 'CONNECTED'
      ? 'bg-emerald-400'
      : status === 'CONNECTING'
        ? 'bg-amber-400 animate-pulse'
        : status === 'ERROR'
          ? 'bg-red-400'
          : 'bg-stone-600';

  const borderClass =
    status === 'CONNECTED' && controlEnabled
      ? 'border-amber-400/65 shadow-[0_0_0_1px_rgba(251,191,36,0.28),0_24px_60px_rgba(0,0,0,0.65)]'
      : 'border-amber-200/16 shadow-[0_24px_60px_rgba(0,0,0,0.65)]';

  const boxStyle = computePaneBoxStyle(feedKey, liveAspectRatio, isFullscreen);

  return (
    <div className="flex flex-col items-center gap-2.5 shrink-0 max-w-full">
      <div
        ref={frameRef}
        style={boxStyle}
        className={`group relative overflow-hidden rounded-2xl bg-[#090203] border transition-all duration-300 ${borderClass} ${
          isFullscreen ? 'rounded-none border-0' : ''
        }`}
      >
        {/* Low-Latency H.264 Hardware-Decoded Video Player */}
        <video
          ref={videoRef}
          muted
          autoPlay
          playsInline
          className={`w-full h-full object-contain bg-[#050403] select-none pointer-events-none ${
            activeTransport === 'video' ? 'block' : 'hidden'
          }`}
        />

        {/* Fallback noVNC Canvas Host */}
        <div
          ref={canvasHostRef}
          onPointerDown={() => {
            if (status === 'CONNECTED' && controlEnabled && !directInputReady && rfbRef.current) {
              rfbRef.current.focus();
            }
          }}
          className={`w-full h-full items-center justify-center ${
            activeTransport === 'vnc' ? 'flex' : 'hidden'
          } ${status === 'CONNECTED' && controlEnabled ? 'cursor-crosshair' : ''}`}
        />

        {/* Instant Direct X11/XTest Interactive Control Overlay (bypasses VNC latency) */}
        {showDirectInputOverlay && (
          <div
            tabIndex={0}
            role="application"
            aria-label="Interactive Kiosk screen control"
            onPointerDown={handleDirectPointerDown}
            onPointerMove={handleDirectPointerMove}
            onPointerUp={handleDirectPointerUp}
            onPointerCancel={handleDirectPointerUp}
            onWheel={handleDirectWheel}
            onContextMenu={(e) => e.preventDefault()}
            onKeyDown={(e) => handleDirectKey(e, true)}
            onKeyUp={(e) => handleDirectKey(e, false)}
            className="absolute inset-0 z-10 cursor-crosshair outline-none touch-none select-none"
          >
            {tapRipple && (
              <span
                key={tapRipple.id}
                style={{ left: tapRipple.x - 14, top: tapRipple.y - 14 }}
                className="pointer-events-none absolute w-7 h-7 rounded-full border-2 border-amber-300/80 bg-amber-300/20 animate-ping"
              />
            )}
          </div>
        )}

        {/* Minimal idle / connecting / error overlay */}
        {status !== 'CONNECTED' && (() => {
          const isPoweredOffState =
            (status === 'ERROR' &&
              (errorTitle === 'HoloBox Powered Off' || holoBoxPowerState === 'powered_off')) ||
            (status === 'IDLE' && holoBoxPowerState === 'powered_off');
          const overlayTitle =
            status === 'CONNECTING'
              ? 'Connecting'
              : status === 'ERROR'
                ? errorTitle || 'Offline'
                : isPoweredOffState
                  ? 'HoloBox Powered Off'
                  : 'Not Connected';
          const overlayHint =
            hint ||
            (status === 'IDLE' && isPoweredOffState
              ? 'The HoloBox appears to be turned off physically. Turn it on, then click to connect.'
              : '');

          return (
            <button
              type="button"
              onClick={() => {
                if (!active) {
                  onRequestConnect();
                } else {
                  startStream();
                }
              }}
              aria-label={`Connect ${label} live feed`}
              className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 px-5 text-center bg-[#090203]/92 cursor-pointer transition-colors hover:bg-[#0b0304]/85"
            >
              <span className="inline-flex items-center gap-2 text-xs font-medium text-stone-200">
                {isPoweredOffState ? (
                  <PowerOff className="w-3.5 h-3.5 text-amber-300 shrink-0" aria-hidden="true" />
                ) : (
                  <span className={`w-2 h-2 rounded-full ${dotClass}`} aria-hidden="true" />
                )}
                <span>{overlayTitle}</span>
              </span>
              {overlayHint && (
                <span className="text-[11px] text-stone-400 leading-snug max-w-[270px]">
                  {overlayHint}
                </span>
              )}
            </button>
          );
        })()}

        {/* Quiet hover-only action icons */}
        <div className="absolute top-3 right-3 z-30 flex items-center gap-1.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity duration-150">
          {active && (
            <button
              type="button"
              onClick={startStream}
              title={`Reconnect ${label}`}
              aria-label={`Reconnect ${label}`}
              className="w-8 h-8 rounded-full bg-black/65 backdrop-blur-md border border-white/12 text-stone-200 hover:text-amber-300 flex items-center justify-center cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={() => void toggleFullscreen()}
            title={isFullscreen ? 'Exit fullscreen' : `Fullscreen ${label}`}
            aria-label={isFullscreen ? 'Exit fullscreen' : `Fullscreen ${label}`}
            className="w-8 h-8 rounded-full bg-black/65 backdrop-blur-md border border-white/12 text-stone-200 hover:text-amber-300 flex items-center justify-center cursor-pointer"
          >
            {isFullscreen ? (
              <Minimize2 className="w-3.5 h-3.5" />
            ) : (
              <Maximize2 className="w-3.5 h-3.5" />
            )}
          </button>
        </div>
      </div>

      {/* Single quiet label underneath */}
      <div className="inline-flex items-center gap-2 text-xs font-medium text-stone-300">
        <span className={`w-1.5 h-1.5 rounded-full ${dotClass}`} aria-hidden="true" />
        <span>{label}</span>
      </div>
    </div>
  );
};

export const LiveFeedView: React.FC<LiveFeedViewProps> = ({
  user,
  actorName,
  isCoreAdmin,
  isOwner,
}) => {
  const [host, setHost] = useState<string>(DEFAULT_TAILSCALE_HOST);
  const [monitorToken, setMonitorToken] = useState<string>('');
  const [kioskRatioPref, setKioskRatioPref] = useState<KioskRatioPref>('16:9');
  const [configLoaded, setConfigLoaded] = useState<boolean>(false);
  const [hasSavedInCloud, setHasSavedInCloud] = useState<boolean>(false);

  // Only connect when explicitly requested by user
  const [isFeedActive, setIsFeedActive] = useState<boolean>(false);
  const [reconnectEpoch, setReconnectEpoch] = useState<number>(0);

  // HoloBox physical power / reachability state
  const [powerState, setPowerState] = useState<HoloBoxPowerState>('checking');
  const [powerBannerDismissed, setPowerBannerDismissed] = useState<boolean>(false);
  const [hologramStatus, setHologramStatus] = useState<FeedStatus>('IDLE');
  const [kioskStatus, setKioskStatus] = useState<FeedStatus>('IDLE');
  const probeRequestIdRef = useRef<number>(0);

  // Two-way Hologram audio state (speaker playback on by default when connected; mic muted until clicked)
  const [soundEnabled, setSoundEnabled] = useState<boolean>(true);
  const [soundLive, setSoundLive] = useState<boolean>(false);
  const [micEnabled, setMicEnabled] = useState<boolean>(false);
  const [micConnecting, setMicConnecting] = useState<boolean>(false);
  const [micLevel, setMicLevel] = useState<number>(0);
  const [availableMics, setAvailableMics] = useState<MediaDeviceInfo[]>([]);
  const [selectedMicId, setSelectedMicId] = useState<string>('');

  // Audio playback refs (Hologram speakers -> Browser)
  const playbackCtxRef = useRef<AudioContext | null>(null);
  const playbackWsRef = useRef<WebSocket | null>(null);
  const nextPlayTimeRef = useRef<number>(0);

  // Microphone capture refs (Browser mic -> Hologram virtual mic)
  const micWsRef = useRef<WebSocket | null>(null);
  const micCtxRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micWorkletRef = useRef<AudioWorkletNode | null>(null);
  const micProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const micSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const micZeroGainRef = useRef<GainNode | null>(null);
  const micSilenceTimerRef = useRef<number | null>(null);

  // Shared real-time single-controller lock state
  const tabSessionIdRef = useRef<string>(createTabSessionId());
  const [controlLock, setControlLock] = useState<ControlLockSnapshot | null>(null);
  const [controlBusy, setControlBusy] = useState<boolean>(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const isSelfControllingRef = useRef<boolean>(false);

  // Owner-only settings modal state
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [draftHost, setDraftHost] = useState<string>(DEFAULT_TAILSCALE_HOST);
  const [draftToken, setDraftToken] = useState<string>('');
  const [draftRatio, setDraftRatio] = useState<KioskRatioPref>('16:9');
  const [savingSettings, setSavingSettings] = useState<boolean>(false);
  const [settingsError, setSettingsError] = useState<string>('');
  const [copiedOrigin, setCopiedOrigin] = useState<boolean>(false);

  // Reboot All confirmation & status banner
  const [rebootModalOpen, setRebootModalOpen] = useState<boolean>(false);
  const [rebooting, setRebooting] = useState<boolean>(false);
  const [statusBanner, setStatusBanner] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null
  );

  // Fast low-latency stream capabilities (probed automatically from HoloBox)
  const [streamCaps, setStreamCaps] = useState<StreamCapabilities | null>(null);
  const [capsChecked, setCapsChecked] = useState<boolean>(false);
  const [upgradeDismissed, setUpgradeDismissed] = useState<boolean>(false);
  const [downloadingUpgrade, setDownloadingUpgrade] = useState<boolean>(false);
  const [copiedUpgradeCmd, setCopiedUpgradeCmd] = useState<boolean>(false);

  const refreshStreamCapabilities = useCallback(
    async (forceRefresh = false) => {
      if (!host) return null;
      const caps = await fetchStreamCapabilities(host, monitorToken, forceRefresh);
      setStreamCaps(caps);
      setCapsChecked(true);
      return caps;
    },
    [host, monitorToken]
  );

  useEffect(() => {
    if (!configLoaded || !isCoreAdmin) return;
    if (powerState !== 'online' && !isFeedActive) return;
    void refreshStreamCapabilities(false);
  }, [configLoaded, isCoreAdmin, isFeedActive, powerState, reconnectEpoch, refreshStreamCapabilities]);

  // Live-sync saved Live Feed config from Firestore so monitorToken is always present for Owner & Core Admins
  useEffect(() => {
    if (!isCoreAdmin) return;
    const settingsRef = doc(db, 'studios', STUDIO_ID, 'settings', 'live_feed');
    const unsubscribe = onSnapshot(
      settingsRef,
      (snap) => {
        if (snap.exists()) {
          const data = snap.data() as {
            host?: string;
            monitorToken?: string;
            kioskRatioPref?: string;
          };
          if (typeof data.host === 'string' && data.host.trim()) {
            setHost(sanitizeHostInput(data.host));
          }
          if (typeof data.monitorToken === 'string') {
            setMonitorToken(data.monitorToken.trim());
          }
          if (
            data.kioskRatioPref === '16:9' ||
            data.kioskRatioPref === '16:10' ||
            data.kioskRatioPref === '9:16'
          ) {
            setKioskRatioPref(data.kioskRatioPref);
          }
          setHasSavedInCloud(Boolean(data.monitorToken && data.monitorToken.trim()));
        } else {
          setHasSavedInCloud(false);
        }
        setConfigLoaded(true);
      },
      (err) => {
        console.warn('Unable to sync persisted Live Feed config:', err);
        setConfigLoaded(true);
      }
    );
    return () => unsubscribe();
  }, [isCoreAdmin]);

  const isFeedActiveRef = useRef<boolean>(isFeedActive);
  useEffect(() => {
    isFeedActiveRef.current = isFeedActive;
  }, [isFeedActive]);

  const checkHoloBoxPower = useCallback(
    async (options?: { reconnectIfOnline?: boolean }) => {
      const reqId = ++probeRequestIdRef.current;
      setPowerState('checking');
      const result = await probeHoloBoxPower(host, Boolean(monitorToken.trim()));
      if (probeRequestIdRef.current !== reqId) return result;
      setPowerState(result.powerState);
      if (result.powerState === 'powered_off') {
        setPowerBannerDismissed(false);
      } else if (
        result.powerState === 'online' &&
        options?.reconnectIfOnline &&
        isFeedActiveRef.current
      ) {
        setReconnectEpoch((n) => n + 1);
      }
      return result;
    },
    [host, monitorToken]
  );

  // Proactively detect whether the HoloBox is powered on when opening Live Feed or changing host
  useEffect(() => {
    if (!isCoreAdmin || !configLoaded) return;
    void checkHoloBoxPower();
  }, [checkHoloBoxPower, configLoaded, isCoreAdmin]);

  // Re-check automatically if the browser goes offline or comes back online
  useEffect(() => {
    if (!isCoreAdmin || !configLoaded) return;
    const onOffline = () => setPowerState('offline_browser');
    const onOnline = () => {
      void checkHoloBoxPower();
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
    };
  }, [checkHoloBoxPower, configLoaded, isCoreAdmin]);

  // Any live stream connection immediately confirms the HoloBox is powered on
  useEffect(() => {
    if (hologramStatus === 'CONNECTED' || kioskStatus === 'CONNECTED') {
      probeRequestIdRef.current += 1;
      setPowerState('online');
      setPowerBannerDismissed(false);
    }
  }, [hologramStatus, kioskStatus]);

  const handlePowerProbeResult = useCallback((result: HoloBoxProbeResult) => {
    probeRequestIdRef.current += 1;
    setPowerState(result.powerState);
    if (result.powerState === 'powered_off') {
      setPowerBannerDismissed(false);
    }
  }, []);

  // Live-sync mutual-exclusion Control Lock across all Core Admins & tabs
  useEffect(() => {
    if (!isCoreAdmin) return;
    const lockRef = doc(db, 'studios', STUDIO_ID, 'control_locks', 'live_feed');
    const unsubscribe = onSnapshot(
      lockRef,
      (snap) => {
        setNowMs(Date.now());
        if (!snap.exists()) {
          setControlLock(null);
          return;
        }
        const data = snap.data() as {
          active?: boolean;
          controllerUid?: string;
          controllerName?: string;
          sessionId?: string;
          updatedAt?: Timestamp | null;
        };
        setControlLock({
          active: Boolean(data.active),
          controllerUid: typeof data.controllerUid === 'string' ? data.controllerUid : '',
          controllerName: typeof data.controllerName === 'string' ? data.controllerName : '',
          sessionId: typeof data.sessionId === 'string' ? data.sessionId : '',
          updatedAtMs:
            data.updatedAt && typeof data.updatedAt.toMillis === 'function'
              ? data.updatedAt.toMillis()
              : null,
        });
      },
      (err) => {
        console.warn('Unable to sync Live Feed control lock:', err);
      }
    );
    return () => unsubscribe();
  }, [isCoreAdmin]);

  const isOwnSessionDoc = Boolean(
    controlLock?.active &&
      controlLock?.controllerUid === user.uid &&
      controlLock?.sessionId === tabSessionIdRef.current
  );
  const isLockLive = Boolean(
    controlLock?.active &&
      (isOwnSessionDoc ||
        controlLock.updatedAtMs === null ||
        nowMs - controlLock.updatedAtMs < CONTROL_LEASE_MS)
  );
  const isSelfControlling = isOwnSessionDoc;
  const isLockedByOther = Boolean(isLockLive && !isSelfControlling);
  const otherControllerLabel =
    controlLock?.controllerUid === user.uid
      ? 'another tab'
      : controlLock?.controllerName?.trim() || 'another admin';

  useEffect(() => {
    isSelfControllingRef.current = isSelfControlling;
  }, [isSelfControlling]);

  useEffect(() => {
    if (!controlLock?.active) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, [controlLock?.active]);

  // ============================================================================
  // Two-Way Audio Helpers: Speaker Playback (audio-out) & Browser Mic (audio-in)
  // ============================================================================

  const ensurePlaybackAudioContext = useCallback(() => {
    if (!playbackCtxRef.current) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      playbackCtxRef.current = new AudioCtx();
    }
    if (playbackCtxRef.current.state === 'suspended') {
      void playbackCtxRef.current.resume().catch(() => {
        // Ignore resume rejection if outside user gesture
      });
    }
    return playbackCtxRef.current;
  }, []);

  const stopSpeakerStream = useCallback(() => {
    if (playbackWsRef.current) {
      try {
        playbackWsRef.current.close();
      } catch {
        // Ignore
      }
      playbackWsRef.current = null;
    }
    nextPlayTimeRef.current = 0;
    setSoundLive(false);
  }, []);

  const stopMicStream = useCallback(() => {
    if (micSilenceTimerRef.current !== null) {
      window.clearTimeout(micSilenceTimerRef.current);
      micSilenceTimerRef.current = null;
    }
    if (micWorkletRef.current) {
      try {
        micWorkletRef.current.port.onmessage = null;
        micWorkletRef.current.disconnect();
      } catch {
        // Ignore
      }
      micWorkletRef.current = null;
    }
    if (micProcessorRef.current) {
      try {
        micProcessorRef.current.disconnect();
      } catch {
        // Ignore
      }
      micProcessorRef.current.onaudioprocess = null;
      micProcessorRef.current = null;
    }
    if (micSourceRef.current) {
      try {
        micSourceRef.current.disconnect();
      } catch {
        // Ignore
      }
      micSourceRef.current = null;
    }
    if (micZeroGainRef.current) {
      try {
        micZeroGainRef.current.disconnect();
      } catch {
        // Ignore
      }
      micZeroGainRef.current = null;
    }
    if (micCtxRef.current) {
      void micCtxRef.current.close().catch(() => {});
      micCtxRef.current = null;
    }
    if (micStreamRef.current) {
      for (const track of micStreamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      }
      micStreamRef.current = null;
    }
    if (micWsRef.current) {
      const wsToClose = micWsRef.current;
      micWsRef.current = null;
      try {
        wsToClose.close();
      } catch {
        // Ignore
      }
    }
    setMicEnabled(false);
    setMicConnecting(false);
    setMicLevel(0);
  }, []);

  // Hologram speaker audio WebSocket lifecycle
  useEffect(() => {
    if (!isFeedActive || !soundEnabled || !isCoreAdmin) {
      stopSpeakerStream();
      return;
    }

    const audioOutUrl = buildStreamWsUrl(host, '/management/monitor/audio-out', monitorToken);
    let cancelled = false;
    const ws = new WebSocket(audioOutUrl);
    ws.binaryType = 'arraybuffer';
    playbackWsRef.current = ws;

    ws.onopen = () => {
      if (cancelled) return;
      setSoundLive(true);
      ensurePlaybackAudioContext();
    };

    ws.onmessage = (event) => {
      if (cancelled || !(event.data instanceof ArrayBuffer) || event.data.byteLength < 2) return;
      const ctx = playbackCtxRef.current;
      if (!ctx) return;
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }

      const evenBytes = event.data.byteLength & ~1;
      const pcm16 = new Int16Array(event.data, 0, evenBytes / 2);
      const buffer = ctx.createBuffer(1, pcm16.length, AUDIO_SAMPLE_RATE);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < pcm16.length; i++) {
        channel[i] = pcm16[i] / 32768;
      }

      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(ctx.destination);

      const now = ctx.currentTime;
      if (nextPlayTimeRef.current < now || nextPlayTimeRef.current > now + 0.35) {
        nextPlayTimeRef.current = now + 0.04;
      }
      src.start(nextPlayTimeRef.current);
      nextPlayTimeRef.current += buffer.duration;
    };

    ws.onerror = () => {
      if (!cancelled) setSoundLive(false);
    };

    ws.onclose = () => {
      if (!cancelled) setSoundLive(false);
    };

    return () => {
      cancelled = true;
      stopSpeakerStream();
    };
  }, [
    ensurePlaybackAudioContext,
    host,
    isCoreAdmin,
    isFeedActive,
    monitorToken,
    reconnectEpoch,
    soundEnabled,
    stopSpeakerStream,
  ]);

  // Auto-stop mic if user disconnects
  useEffect(() => {
    if (!isFeedActive && micEnabled) {
      stopMicStream();
    }
  }, [isFeedActive, micEnabled, stopMicStream]);

  // Cleanup audio contexts & mic on unmount
  useEffect(() => {
    return () => {
      stopSpeakerStream();
      stopMicStream();
      if (playbackCtxRef.current) {
        void playbackCtxRef.current.close().catch(() => {});
        playbackCtxRef.current = null;
      }
    };
  }, [stopMicStream, stopSpeakerStream]);

  const startMicStream = useCallback(
    async (overrideDeviceId?: string) => {
      if (micConnecting) return;
      if (micEnabled && overrideDeviceId === undefined) return;
      if (overrideDeviceId !== undefined) {
        stopMicStream();
      }
      setMicConnecting(true);
      setStatusBanner(null);

      // Create & resume AudioContext synchronously inside the click gesture so Chrome/Safari never stalls capture
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const micCtx = new AudioCtx();
      micCtxRef.current = micCtx;
      micCtx.onstatechange = () => {
        if (micCtxRef.current === micCtx && micCtx.state === 'suspended') {
          void micCtx.resume().catch(() => {});
        }
      };
      void micCtx.resume().catch(() => {});

      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error('Microphone access requires HTTPS in a supported browser.');
        }

        const deviceIdToUse = overrideDeviceId !== undefined ? overrideDeviceId : selectedMicId;
        const audioConstraints: MediaTrackConstraints = {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        };
        if (deviceIdToUse) {
          audioConstraints.deviceId = { exact: deviceIdToUse };
        }

        const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
        micStreamRef.current = stream;

        const audioTrack = stream.getAudioTracks()[0];
        const activeMicLabel = audioTrack?.label || 'selected microphone';
        if (audioTrack) {
          audioTrack.enabled = true;
          const activeDeviceId = audioTrack.getSettings().deviceId || deviceIdToUse || '';
          if (activeDeviceId) {
            setSelectedMicId(activeDeviceId);
          }
          if (audioTrack.muted) {
            setStatusBanner({
              kind: 'err',
              text: `Microphone "${activeMicLabel}" is muted by your system. Unmute it or pick another mic.`,
            });
          }
        }

        if (navigator.mediaDevices?.enumerateDevices) {
          void navigator.mediaDevices
            .enumerateDevices()
            .then((devices) => {
              const mics = devices.filter((d) => d.kind === 'audioinput' && d.deviceId);
              setAvailableMics(mics);
              if (audioTrack) {
                const trackDevId = audioTrack.getSettings().deviceId || '';
                const matched =
                  mics.find((m) => m.deviceId === trackDevId) ||
                  mics.find((m) => m.label && m.label === audioTrack.label);
                if (matched) {
                  setSelectedMicId(matched.deviceId);
                }
              }
            })
            .catch(() => {});
        }

        const audioInUrl = buildStreamWsUrl(host, '/management/monitor/audio-in', monitorToken);
        const ws = new WebSocket(audioInUrl);
        ws.binaryType = 'arraybuffer';
        micWsRef.current = ws;

        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const finishError = (fallbackMsg: string) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timeout);
            void probeHoloBoxPower(host, Boolean(monitorToken.trim())).then((probe) => {
              handlePowerProbeResult(probe);
              if (probe.powerState === 'powered_off') {
                reject(
                  new Error(
                    'HoloBox appears to be powered off. Turn it on physically before enabling the microphone.'
                  )
                );
              } else if (probe.powerState === 'offline_browser') {
                reject(new Error(probe.hint));
              } else {
                reject(new Error(fallbackMsg));
              }
            });
          };
          const timeout = window.setTimeout(() => {
            finishError('Mic bridge timed out. Make sure the HoloBox audio bridge is running.');
          }, 5000);
          ws.onopen = () => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timeout);
            resolve();
          };
          ws.onerror = () => {
            finishError(
              'Mic connection rejected by HoloBox. Check that the updated kiosk-monitor-plugin.js is running.'
            );
          };
          ws.onclose = () => {
            finishError(
              'Mic stream closed by HoloBox. Check that hologram-virtual-mic is active.'
            );
          };
        });

        if (micCtx.state === 'suspended') {
          await micCtx.resume().catch(() => {});
        }

        const source = micCtx.createMediaStreamSource(stream);
        micSourceRef.current = source;

        const zeroGain = micCtx.createGain();
        zeroGain.gain.value = 0;
        micZeroGainRef.current = zeroGain;

        let lastMeterUpdate = 0;
        let framesReceived = 0;
        let heardAnySignal = false;
        const handleAudioFrame = (input: Float32Array) => {
          if (!micWsRef.current || micWsRef.current.readyState !== WebSocket.OPEN) return;
          framesReceived += 1;

          const now = performance.now();
          if (now - lastMeterUpdate > 75) {
            let sumSq = 0;
            for (let i = 0; i < input.length; i += 2) {
              sumSq += input[i] * input[i];
            }
            const rms = Math.sqrt(sumSq / Math.max(1, input.length / 2));
            if (rms > 0.0008) {
              if (!heardAnySignal) {
                heardAnySignal = true;
                if (micSilenceTimerRef.current !== null) {
                  window.clearTimeout(micSilenceTimerRef.current);
                  micSilenceTimerRef.current = null;
                }
                setStatusBanner((prev) =>
                  prev && prev.text.startsWith('No audio detected from') ? null : prev
                );
              }
            }
            setMicLevel(Math.min(1, rms * 14));
            lastMeterUpdate = now;
          }

          if (micWsRef.current.bufferedAmount < 48 * 1024) {
            const pcm16 = downsampleToInt16(input, micCtx.sampleRate, AUDIO_SAMPLE_RATE);
            micWsRef.current.send(pcm16.buffer);
          }
        };

        let usedWorklet = false;
        if (typeof AudioWorkletNode !== 'undefined' && micCtx.audioWorklet) {
          const blob = new Blob([MIC_WORKLET_CODE], { type: 'application/javascript' });
          const workletUrl = URL.createObjectURL(blob);
          try {
            await micCtx.audioWorklet.addModule(workletUrl);
            const workletNode = new AudioWorkletNode(micCtx, 'hhh-mic-processor', {
              numberOfInputs: 1,
              numberOfOutputs: 1,
            });
            micWorkletRef.current = workletNode;
            workletNode.port.onmessage = (ev: MessageEvent<Float32Array>) => {
              if (ev.data && ev.data.length) {
                handleAudioFrame(ev.data);
              }
            };
            source.connect(workletNode);
            workletNode.connect(zeroGain);
            zeroGain.connect(micCtx.destination);
            usedWorklet = true;
          } catch {
            usedWorklet = false;
          } finally {
            URL.revokeObjectURL(workletUrl);
          }
        }

        if (!usedWorklet) {
          const processor = micCtx.createScriptProcessor(2048, 2, 1);
          micProcessorRef.current = processor;
          processor.onaudioprocess = (ev) => {
            const ch0 = ev.inputBuffer.getChannelData(0);
            if (ev.inputBuffer.numberOfChannels > 1) {
              const ch1 = ev.inputBuffer.getChannelData(1);
              const mixed = new Float32Array(ch0.length);
              for (let i = 0; i < ch0.length; i++) {
                mixed[i] = (ch0[i] + ch1[i]) * 0.5;
              }
              handleAudioFrame(mixed);
            } else {
              handleAudioFrame(ch0);
            }
          };
          source.connect(processor);
          processor.connect(zeroGain);
          zeroGain.connect(micCtx.destination);
        }

        micSilenceTimerRef.current = window.setTimeout(() => {
          if (micWsRef.current !== ws || heardAnySignal) return;
          if (framesReceived === 0) {
            setStatusBanner({
              kind: 'err',
              text: `Browser paused audio capture (${micCtx.state}). Click Mic Live off and back on, or switch mics.`,
            });
          } else {
            setStatusBanner({
              kind: 'err',
              text: `No audio detected from "${activeMicLabel}". Check your mic mute/input volume or pick another mic next to Mic Live.`,
            });
          }
        }, 3500);

        ws.onclose = () => {
          const wasActive = micWsRef.current === ws;
          stopMicStream();
          if (wasActive) {
            setStatusBanner({
              kind: 'err',
              text: 'Mic disconnected by teamhd. Check that hhh_remote_mic_sink is running (pm2 logs server).',
            });
          }
        };

        if (!isFeedActive) {
          ensurePlaybackAudioContext();
          setIsFeedActive(true);
          setReconnectEpoch((n) => n + 1);
        }

        setMicEnabled(true);
        setMicConnecting(false);
      } catch (err) {
        stopMicStream();
        setStatusBanner({
          kind: 'err',
          text: err instanceof Error ? err.message : 'Unable to start microphone.',
        });
      }
    },
    [
      ensurePlaybackAudioContext,
      handlePowerProbeResult,
      host,
      isFeedActive,
      micConnecting,
      micEnabled,
      monitorToken,
      selectedMicId,
      stopMicStream,
    ]
  );

  const handleToggleSound = () => {
    if (!soundEnabled) {
      ensurePlaybackAudioContext();
      setSoundEnabled(true);
    } else {
      setSoundEnabled(false);
    }
  };

  const handleToggleMic = () => {
    if (micEnabled) {
      stopMicStream();
    } else {
      void startMicStream();
    }
  };

  const handleSelectMicDevice = (deviceId: string) => {
    setSelectedMicId(deviceId);
    if (micEnabled) {
      void startMicStream(deviceId);
    }
  };

  // ============================================================================
  // Control Lock Transactions
  // ============================================================================

  const releaseControlLock = useCallback(async () => {
    const lockRef = doc(db, 'studios', STUDIO_ID, 'control_locks', 'live_feed');
    const mySessionId = tabSessionIdRef.current;
    try {
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(lockRef);
        if (!snap.exists()) return;
        const data = snap.data() as {
          active?: boolean;
          controllerUid?: string;
          sessionId?: string;
        };
        if (
          data.active &&
          data.controllerUid === user.uid &&
          data.sessionId === mySessionId
        ) {
          tx.set(lockRef, {
            lockId: 'live_feed',
            studioId: STUDIO_ID,
            active: false,
            controllerUid: '',
            controllerName: '',
            sessionId: '',
            updatedAt: serverTimestamp(),
          });
        }
      });
    } catch {
      // Ignore release races if already expired or taken over by Owner
    }
  }, [user.uid]);

  const acquireControlLock = useCallback(
    async (forceTakeover = false) => {
      if (controlBusy) return;
      setControlBusy(true);
      setStatusBanner(null);

      const lockRef = doc(db, 'studios', STUDIO_ID, 'control_locks', 'live_feed');
      const mySessionId = tabSessionIdRef.current;
      const safeActorName =
        (actorName || user.displayName || 'Core Admin').trim().slice(0, 80) || 'Core Admin';

      try {
        await runTransaction(db, async (tx) => {
          const snap = await tx.get(lockRef);
          if (snap.exists()) {
            const existing = snap.data() as {
              active?: boolean;
              controllerUid?: string;
              controllerName?: string;
              sessionId?: string;
              updatedAt?: Timestamp | null;
            };
            const existingMs =
              existing.updatedAt && typeof existing.updatedAt.toMillis === 'function'
                ? existing.updatedAt.toMillis()
                : Date.now();
            const stillFresh = Date.now() - existingMs < CONTROL_LEASE_MS;
            const heldByOther =
              Boolean(existing.active) &&
              stillFresh &&
              (existing.controllerUid !== user.uid || existing.sessionId !== mySessionId);

            if (heldByOther && !(forceTakeover && isOwner)) {
              const holder =
                existing.controllerUid === user.uid
                  ? 'another tab'
                  : existing.controllerName?.trim() || 'another admin';
              throw new Error(`Control is currently in use by ${holder}.`);
            }
          }

          tx.set(lockRef, {
            lockId: 'live_feed',
            studioId: STUDIO_ID,
            active: true,
            controllerUid: user.uid,
            controllerName: safeActorName,
            sessionId: mySessionId,
            updatedAt: serverTimestamp(),
          });
        });

        if (!isFeedActive) {
          ensurePlaybackAudioContext();
          setIsFeedActive(true);
          setReconnectEpoch((n) => n + 1);
        }
      } catch (err) {
        setStatusBanner({
          kind: 'err',
          text:
            err instanceof Error
              ? err.message
              : 'Another Core Admin currently holds control.',
        });
      } finally {
        setControlBusy(false);
      }
    },
    [
      actorName,
      controlBusy,
      ensurePlaybackAudioContext,
      isFeedActive,
      isOwner,
      user.displayName,
      user.uid,
    ]
  );

  // Renew control lease every 20s while this tab holds control (45s server TTL)
  useEffect(() => {
    if (!isSelfControlling) return;
    const lockRef = doc(db, 'studios', STUDIO_ID, 'control_locks', 'live_feed');
    const mySessionId = tabSessionIdRef.current;
    const safeActorName =
      (actorName || user.displayName || 'Core Admin').trim().slice(0, 80) || 'Core Admin';

    const renew = () => {
      void runTransaction(db, async (tx) => {
        const snap = await tx.get(lockRef);
        if (!snap.exists()) return;
        const data = snap.data() as {
          active?: boolean;
          controllerUid?: string;
          sessionId?: string;
        };
        if (data.active && data.controllerUid === user.uid && data.sessionId === mySessionId) {
          tx.set(lockRef, {
            lockId: 'live_feed',
            studioId: STUDIO_ID,
            active: true,
            controllerUid: user.uid,
            controllerName: safeActorName,
            sessionId: mySessionId,
            updatedAt: serverTimestamp(),
          });
        }
      }).catch(() => {
        // Ignore transient renewal errors
      });
    };

    const interval = window.setInterval(renew, CONTROL_HEARTBEAT_MS);
    return () => window.clearInterval(interval);
  }, [actorName, isSelfControlling, user.displayName, user.uid]);

  // Release control cleanly if the user leaves the tab or closes the window
  useEffect(() => {
    const onUnload = () => {
      if (isSelfControllingRef.current) {
        void releaseControlLock();
      }
    };
    window.addEventListener('beforeunload', onUnload);
    window.addEventListener('pagehide', onUnload);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
      window.removeEventListener('pagehide', onUnload);
      if (isSelfControllingRef.current) {
        void releaseControlLock();
      }
    };
  }, [releaseControlLock]);

  if (!isCoreAdmin) {
    return null;
  }

  const currentOrigin =
    typeof window !== 'undefined' ? window.location.origin : 'https://hinduheritagehall.com';
  const hologramWsUrl = buildStreamWsUrl(host, '/management/monitor/hologram', monitorToken);
  const kioskWsUrl = buildStreamWsUrl(host, '/management/monitor/kiosk', monitorToken);
  const hologramVideoWsUrl = buildStreamWsUrl(host, '/management/monitor/hologram-video', monitorToken);
  const kioskVideoWsUrl = buildStreamWsUrl(host, '/management/monitor/kiosk-video', monitorToken);
  const kioskInputWsUrl = buildStreamWsUrl(host, '/management/monitor/kiosk-input', monitorToken);

  const onePasteStreamUpgradeCmd = [
    'set "BUNDLE="',
    'for /f "delims=" %F in (\'dir /b /o-d "C:\\Users\\srish\\Downloads\\bharat-heritage-live-temple-ui*.tar.gz"\') do @if not defined BUNDLE set "BUNDLE=%F"',
    'echo Uploading %BUNDLE%',
    `scp "C:\\Users\\srish\\Downloads\\%BUNDLE%" heritage_hologram@100.72.240.33:~/bharat-heritage-live-temple-ui-latest.tar.gz && ssh -t heritage_hologram@100.72.240.33 "rm -rf ~/bharat-heritage-live-temple-ui && tar -xzf ~/bharat-heritage-live-temple-ui-latest.tar.gz && cd ~/bharat-heritage-live-temple-ui && ADD_ORIGIN='${currentOrigin}' bash install-temple-ui.sh"`,
  ].join('\n');

  const handleDownloadStreamBundle = async () => {
    if (downloadingUpgrade) return;
    setDownloadingUpgrade(true);
    try {
      const idToken = await user.getIdToken();
      const res = await fetch(`/api/bharat-heritage-live/theme-bundle.tar.gz?t=${Date.now()}`, {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (!res.ok) {
        throw new Error(`Bundle download failed (HTTP ${res.status}).`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const a = document.createElement('a');
      a.href = url;
      a.download = `bharat-heritage-live-temple-ui-${stamp}.tar.gz`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    } catch (err) {
      setStatusBanner({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Unable to download HoloBox update bundle.',
      });
    } finally {
      setDownloadingUpgrade(false);
    }
  };

  const handleCopyStreamUpgradeCmd = async () => {
    try {
      await navigator.clipboard.writeText(onePasteStreamUpgradeCmd);
      setCopiedUpgradeCmd(true);
      window.setTimeout(() => setCopiedUpgradeCmd(false), 2000);
    } catch {
      // Ignore clipboard denial
    }
  };

  const needsHoloBoxStreamUpgrade =
    capsChecked &&
    powerState === 'online' &&
    (!streamCaps || streamCaps.pluginVersion !== EXPECTED_STREAM_PLUGIN_VERSION);

  const kioskDefaultAspect =
    kioskRatioPref === '9:16' ? 9 / 16 : kioskRatioPref === '16:10' ? 16 / 10 : 16 / 9;

  const effectiveControlEnabled = isFeedActive && isSelfControlling;

  const handleToggleConnect = () => {
    setStatusBanner(null);
    if (isFeedActive) {
      setIsFeedActive(false);
      stopMicStream();
      if (isSelfControlling) {
        void releaseControlLock();
      }
    } else {
      ensurePlaybackAudioContext();
      setPowerBannerDismissed(false);
      if (powerState === 'powered_off') {
        setPowerState('checking');
      }
      setIsFeedActive(true);
      setReconnectEpoch((n) => n + 1);
    }
  };

  const handleControlClick = () => {
    if (isSelfControlling) {
      void releaseControlLock();
    } else if (isLockedByOther) {
      if (isOwner) {
        void acquireControlLock(true);
      }
    } else {
      void acquireControlLock(false);
    }
  };

  const handleOpenSettings = () => {
    if (!isOwner) return;
    setDraftHost(host);
    setDraftToken(monitorToken);
    setDraftRatio(kioskRatioPref);
    setSettingsError('');
    setSettingsOpen(true);
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isOwner) return;

    const nextHost = sanitizeHostInput(draftHost);
    const nextToken = draftToken.trim().slice(0, 160);
    setSavingSettings(true);
    setSettingsError('');

    try {
      await setDoc(doc(db, 'studios', STUDIO_ID, 'settings', 'live_feed'), {
        settingId: 'live_feed',
        studioId: STUDIO_ID,
        host: nextHost,
        monitorToken: nextToken,
        kioskRatioPref: draftRatio,
        updatedByUid: user.uid,
        updatedAt: serverTimestamp(),
      });
      setHost(nextHost);
      setMonitorToken(nextToken);
      setKioskRatioPref(draftRatio);
      setHasSavedInCloud(Boolean(nextToken));
      setSettingsOpen(false);
      if (isFeedActive) {
        setReconnectEpoch((n) => n + 1);
      }
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.WRITE, LIVE_FEED_SETTINGS_PATH);
      } catch (wrapped) {
        setSettingsError(
          wrapped instanceof Error ? wrapped.message : 'Unable to save Live Feed settings.'
        );
      }
    } finally {
      setSavingSettings(false);
    }
  };

  const handleRebootAll = async () => {
    if (rebooting) return;
    setRebooting(true);
    setStatusBanner(null);

    try {
      const rebootUrl = buildHttpEndpointUrl(host, '/management/monitor/reboot');
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (monitorToken.trim()) {
        headers.Authorization = `Bearer ${monitorToken.trim()}`;
      }

      const res = await fetch(rebootUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ target: 'all' }),
      });

      const payload = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        kiosk?: { ok?: boolean; detail?: string };
      };

      if (!res.ok) {
        throw new Error(payload.error || `Reboot rejected (HTTP ${res.status}).`);
      }

      setRebootModalOpen(false);
      setIsFeedActive(false);
      stopMicStream();
      if (isSelfControlling) {
        void releaseControlLock();
      }

      const kioskWarn =
        payload.kiosk && payload.kiosk.ok === false
          ? ` (Kiosk note: ${payload.kiosk.detail || 'check sudoers'})`
          : '';
      setStatusBanner({
        kind: 'ok',
        text: `Rebooting Hologram & Kiosk now${kioskWarn}. Wait ~60 seconds, then click Connect.`,
      });
    } catch (err) {
      setRebootModalOpen(false);
      const isHttpRejection =
        err instanceof Error && /Reboot rejected|Unauthorized|Origin not allowed/i.test(err.message);
      if (!isHttpRejection) {
        const probe = await probeHoloBoxPower(host, Boolean(monitorToken.trim()));
        handlePowerProbeResult(probe);
        if (probe.powerState === 'powered_off') {
          setStatusBanner({
            kind: 'err',
            text: 'HoloBox appears to be powered off and cannot be rebooted remotely. Turn it on physically first.',
          });
          return;
        }
      }
      setStatusBanner({
        kind: 'err',
        text:
          err instanceof Error
            ? err.message
            : 'Unable to reach the HoloBox. Make sure it is powered on and Tailscale is connected.',
      });
    } finally {
      setRebooting(false);
    }
  };

  const handleCopyOrigin = async () => {
    try {
      await navigator.clipboard.writeText(currentOrigin);
      setCopiedOrigin(true);
      window.setTimeout(() => setCopiedOrigin(false), 2000);
    } catch {
      // Ignore clipboard denial
    }
  };

  const anyPaneConnected = hologramStatus === 'CONNECTED' || kioskStatus === 'CONNECTED';

  return (
    <div className="relative min-h-[78vh] flex flex-col items-center justify-center py-2 gap-4">
      {/* Top toolbar: HoloBox Power Status (left) + Live Controls (right) */}
      <div className="w-full flex flex-wrap items-center justify-between gap-2 z-10">
        {/* HoloBox Power Detection Status */}
        <button
          type="button"
          onClick={() => void checkHoloBoxPower({ reconnectIfOnline: true })}
          disabled={!configLoaded || powerState === 'checking'}
          title={
            powerState === 'online'
              ? 'HoloBox is powered on and reachable. Click to re-check.'
              : powerState === 'powered_off'
                ? 'HoloBox is not responding — it appears to be powered off. Click to check again.'
                : powerState === 'offline_browser'
                  ? 'Your device appears offline. Click to check again.'
                  : 'Checking whether the HoloBox is powered on...'
          }
          className={`px-3 py-2 text-xs font-medium inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer transition-colors disabled:opacity-70 ${
            powerState === 'powered_off'
              ? 'liquid-btn-dark text-amber-200 border-amber-400/50'
              : powerState === 'offline_browser'
                ? 'liquid-btn-dark text-red-200'
                : 'liquid-btn-dark text-stone-200 hover:text-amber-200'
          }`}
        >
          {powerState === 'checking' ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-300" />
          ) : powerState === 'online' ? (
            <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0" aria-hidden="true" />
          ) : powerState === 'powered_off' ? (
            <PowerOff className="w-3.5 h-3.5 text-amber-300 shrink-0" />
          ) : (
            <WifiOff className="w-3.5 h-3.5 text-red-300 shrink-0" />
          )}
          <span>
            {powerState === 'checking'
              ? 'Checking HoloBox...'
              : powerState === 'online'
                ? 'HoloBox On'
                : powerState === 'powered_off'
                  ? 'HoloBox Powered Off'
                  : 'No Internet'}
          </span>
        </button>

        {/* Right controls: Audio + Mic + Exclusive Control + Connect/Disconnect + Reboot All + Owner Settings */}
        <div className="flex flex-wrap items-center justify-end gap-2 ml-auto">
          {isLockedByOther && (
            <span className="inline-flex items-center gap-1.5 text-xs text-amber-300/90 mr-1">
              <Lock className="w-3.5 h-3.5 shrink-0" />
              <span>In use by {otherControllerLabel}</span>
            </span>
          )}

          {/* Hologram Speaker Mute / Unmute */}
          <button
            type="button"
            onClick={handleToggleSound}
            title={soundEnabled ? 'Mute Hologram audio' : 'Unmute Hologram audio'}
            className={`px-3.5 py-2 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
              soundEnabled && soundLive
                ? 'liquid-btn-dark text-emerald-300 hover:text-emerald-200'
                : 'liquid-btn-dark text-stone-300 hover:text-amber-200'
            }`}
          >
            {soundEnabled ? (
              <Volume2 className="w-3.5 h-3.5" />
            ) : (
              <VolumeX className="w-3.5 h-3.5 text-stone-500" />
            )}
            <span>{soundEnabled ? 'Sound On' : 'Muted'}</span>
          </button>

          {/* Microphone to Hologram Mute / Unmute */}
          <button
            type="button"
            onClick={handleToggleMic}
            disabled={!configLoaded || micConnecting}
            title={
              micEnabled
                ? 'Mute microphone to Hologram'
                : 'Unmute microphone so you can talk to the Hologram when you press the Kiosk button'
            }
            className={`px-3.5 py-2 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors disabled:opacity-50 ${
              micEnabled
                ? 'liquid-btn-primary'
                : 'liquid-btn-dark text-stone-300 hover:text-amber-200'
            }`}
          >
            {micConnecting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : micEnabled ? (
              <Mic className="w-3.5 h-3.5" />
            ) : (
              <MicOff className="w-3.5 h-3.5 text-stone-500" />
            )}
            <span>{micEnabled ? 'Mic Live' : 'Mic Off'}</span>
            {micEnabled && (
              <span
                aria-hidden="true"
                className="w-6 h-1.5 rounded-full bg-black/35 overflow-hidden inline-flex items-center"
              >
                <span
                  className="h-full bg-white transition-transform duration-75 origin-left w-full"
                  style={{ transform: `scaleX(${Math.max(0.12, micLevel)})` }}
                />
              </span>
            )}
          </button>

          {micEnabled && availableMics.length > 0 && (
            <select
              value={selectedMicId}
              onChange={(e) => handleSelectMicDevice(e.target.value)}
              aria-label="Select microphone input"
              title="Active microphone input"
              className="max-w-[175px] px-2.5 py-2 text-xs text-stone-200 bg-black/45 border border-emerald-400/30 rounded-full outline-none focus:border-emerald-300 cursor-pointer truncate"
            >
              {availableMics.map((mic, idx) => (
                <option key={mic.deviceId} value={mic.deviceId} className="bg-[#100405] text-stone-100">
                  {mic.label || `Microphone ${idx + 1}`}
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            onClick={handleControlClick}
            disabled={controlBusy || (isLockedByOther && !isOwner)}
            title={
              isSelfControlling
                ? 'Release Kiosk control'
                : isLockedByOther
                  ? isOwner
                    ? `Take Kiosk control from ${otherControllerLabel}`
                    : `Kiosk control is locked by ${otherControllerLabel}`
                  : 'Take exclusive mouse & keyboard control of the Kiosk'
            }
            className={`px-3.5 py-2 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
              isSelfControlling
                ? 'liquid-btn-primary'
                : 'liquid-btn-dark text-stone-300 hover:text-amber-200'
            }`}
          >
            {controlBusy ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : isSelfControlling ? (
              <MousePointerClick className="w-3.5 h-3.5" />
            ) : isLockedByOther ? (
              <Lock className="w-3.5 h-3.5 text-amber-400" />
            ) : (
              <Eye className="w-3.5 h-3.5 text-stone-400" />
            )}
            <span>
              {isSelfControlling
                ? 'Controlling Kiosk'
                : isLockedByOther
                  ? isOwner
                    ? 'Take Control'
                    : 'Locked'
                  : 'Control Kiosk'}
            </span>
          </button>

          <button
            type="button"
            onClick={handleToggleConnect}
            disabled={!configLoaded}
            className={`px-4 py-2 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
              isFeedActive ? 'liquid-btn-secondary' : 'liquid-btn-primary'
            }`}
          >
            {isFeedActive ? (
              <>
                <WifiOff className="w-3.5 h-3.5" />
                <span>Disconnect</span>
              </>
            ) : (
              <>
                <PlugZap className="w-3.5 h-3.5" />
                <span>Connect</span>
              </>
            )}
          </button>


          <button
            type="button"
            onClick={() => setRebootModalOpen(true)}
            disabled={!configLoaded || rebooting}
            title="Reboot Hologram and Kiosk devices"
            className="px-3.5 py-2 text-xs font-medium liquid-btn-dark text-red-300 hover:text-red-200 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            {rebooting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Power className="w-3.5 h-3.5" />
            )}
            <span>Reboot All</span>
          </button>

          {isOwner && (
            <button
              type="button"
              onClick={handleOpenSettings}
              title="Live Feed settings (Owner only)"
              aria-label="Live Feed settings"
              className="w-9 h-9 rounded-full liquid-btn-dark flex items-center justify-center text-stone-400 hover:text-amber-300 cursor-pointer transition-colors"
            >
              <Settings2 className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Clear notice whenever HoloBox appears powered off */}
      {powerState === 'powered_off' && !powerBannerDismissed && !anyPaneConnected && (
        <div className="max-w-2xl w-full px-4 py-3 text-xs liquid-banner-warn flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0 flex-1">
            <PowerOff className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
            <div className="leading-relaxed">
              <span className="font-semibold text-amber-100">HoloBox appears to be powered off. </span>
              <span className="text-amber-100/85">
                The unit isn&apos;t responding — make sure the HoloBox is turned on physically (and Tailscale is connected if it&apos;s already running).
              </span>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                void checkHoloBoxPower({ reconnectIfOnline: true });
              }}
              className="px-3 py-1.5 text-xs font-medium liquid-btn-dark text-amber-100 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              <span>Check Again</span>
            </button>
            <button
              type="button"
              onClick={() => setPowerBannerDismissed(true)}
              aria-label="Dismiss"
              className="text-amber-200/80 hover:text-white cursor-pointer p-1"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {statusBanner && (
        <div
          className={`max-w-xl w-full px-4 py-2.5 text-xs flex items-center justify-between gap-3 ${
            statusBanner.kind === 'ok'
              ? 'liquid-banner-ok text-emerald-100'
              : 'liquid-banner-err text-red-100'
          }`}
        >
          <span>{statusBanner.text}</span>
          <button
            type="button"
            onClick={() => setStatusBanner(null)}
            aria-label="Dismiss"
            className="text-stone-300 hover:text-white cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* One-click HoloBox fast-streaming update prompt (disappears automatically once installed) */}
      {needsHoloBoxStreamUpgrade && !upgradeDismissed && (
        <div className="max-w-3xl w-full px-4 py-3 text-xs liquid-banner-warn flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0 flex-1">
            <Zap className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
            <div className="leading-relaxed">
              <span className="font-semibold text-amber-100">Install Fast Live Feed Update on HoloBox: </span>
              <span className="text-amber-100/85">
                Download the bundle and paste the command in Windows Command Prompt to enable smooth 30fps Hologram video and instant Kiosk clicks.
              </span>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={downloadingUpgrade}
              onClick={() => void handleDownloadStreamBundle()}
              className="px-3 py-1.5 text-xs font-medium liquid-btn-primary inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
            >
              {downloadingUpgrade ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Download className="w-3.5 h-3.5" />
              )}
              <span>1. Download Bundle</span>
            </button>
            <button
              type="button"
              onClick={() => void handleCopyStreamUpgradeCmd()}
              className="px-3 py-1.5 text-xs font-medium liquid-btn-dark text-amber-100 inline-flex items-center gap-1.5 cursor-pointer"
            >
              {copiedUpgradeCmd ? (
                <Check className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <Copy className="w-3.5 h-3.5 text-amber-300" />
              )}
              <span>{copiedUpgradeCmd ? 'Copied CMD' : '2. Copy Command'}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                void refreshStreamCapabilities(true).then((caps) => {
                  if (caps && caps.pluginVersion === EXPECTED_STREAM_PLUGIN_VERSION && isFeedActive) {
                    setReconnectEpoch((n) => n + 1);
                  }
                });
              }}
              className="px-2.5 py-1.5 text-xs font-medium liquid-btn-dark text-stone-200 inline-flex items-center gap-1 cursor-pointer"
              title="Re-check HoloBox after running the command"
            >
              <RefreshCw className="w-3 h-3" />
              <span>Verify</span>
            </button>
            <button
              type="button"
              onClick={() => setUpgradeDismissed(true)}
              aria-label="Dismiss"
              className="text-amber-200/80 hover:text-white cursor-pointer p-1"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Dual Live Feed Canvas: Big Hologram (left) + Compact Controllable Kiosk (right) */}
      <div className="w-full flex flex-col lg:flex-row items-center justify-center gap-6 lg:gap-8 px-2 my-auto">
        <ScreenStreamPane
          label="Hologram"
          feedKey="hologram"
          host={host}
          wsUrl={hologramWsUrl}
          videoWsUrl={hologramVideoWsUrl}
          preferVideo={Boolean(streamCaps?.hologramVideo)}
          hasToken={Boolean(monitorToken.trim())}
          active={isFeedActive}
          controlEnabled={false}
          reconnectEpoch={reconnectEpoch}
          defaultAspectRatio={9 / 16}
          otherPaneConnected={kioskStatus === 'CONNECTED'}
          holoBoxPowerState={powerState}
          onStatusChange={setHologramStatus}
          onPowerProbeResult={handlePowerProbeResult}
          onRequestConnect={() => {
            setStatusBanner(null);
            setPowerBannerDismissed(false);
            if (powerState === 'powered_off') {
              setPowerState('checking');
            }
            ensurePlaybackAudioContext();
            setIsFeedActive(true);
            setReconnectEpoch((n) => n + 1);
          }}
        />

        <ScreenStreamPane
          label="Kiosk"
          feedKey="kiosk"
          host={host}
          wsUrl={kioskWsUrl}
          videoWsUrl={kioskVideoWsUrl}
          inputWsUrl={kioskInputWsUrl}
          preferVideo={Boolean(streamCaps?.kioskVideo)}
          useDirectInput={Boolean(streamCaps?.kioskDirectInput)}
          hasToken={Boolean(monitorToken.trim())}
          active={isFeedActive}
          controlEnabled={effectiveControlEnabled}
          reconnectEpoch={reconnectEpoch}
          defaultAspectRatio={kioskDefaultAspect}
          otherPaneConnected={hologramStatus === 'CONNECTED'}
          holoBoxPowerState={powerState}
          onStatusChange={setKioskStatus}
          onPowerProbeResult={handlePowerProbeResult}
          onRequestConnect={() => {
            setStatusBanner(null);
            setPowerBannerDismissed(false);
            if (powerState === 'powered_off') {
              setPowerState('checking');
            }
            ensurePlaybackAudioContext();
            setIsFeedActive(true);
            setReconnectEpoch((n) => n + 1);
          }}
        />
      </div>

      {/* Reboot All Devices Confirmation Modal */}
      {rebootModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => !rebooting && setRebootModalOpen(false)}
        >
          <div
            className="w-full max-w-md liquid-glass p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-stone-100">Reboot All Devices?</h3>
              <button
                type="button"
                disabled={rebooting}
                onClick={() => setRebootModalOpen(false)}
                aria-label="Close"
                className="w-8 h-8 rounded-full hover:bg-white/10 text-stone-400 hover:text-stone-100 flex items-center justify-center cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-stone-300 leading-relaxed">
              This will restart both the <strong>Hologram</strong> and the <strong>Kiosk</strong>.
              Both screens will go offline for about 60 seconds while they reboot and launch again.
            </p>
            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={rebooting}
                onClick={() => setRebootModalOpen(false)}
                className="px-4 py-2 text-xs font-medium liquid-btn-secondary cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={rebooting}
                onClick={() => void handleRebootAll()}
                className="px-4 py-2 text-xs font-semibold rounded-xl bg-red-950/75 hover:bg-red-900/80 border border-red-400/60 text-red-200 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {rebooting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Power className="w-3.5 h-3.5" />
                )}
                <span>{rebooting ? 'Rebooting...' : 'Reboot All'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Owner-Only Connection Settings Modal */}
      {isOwner && settingsOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => !savingSettings && setSettingsOpen(false)}
        >
          <div
            className="w-full max-w-lg liquid-glass p-6 space-y-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-stone-100">Live Feed Settings</h3>
              <button
                type="button"
                disabled={savingSettings}
                onClick={() => setSettingsOpen(false)}
                aria-label="Close"
                className="w-8 h-8 rounded-full hover:bg-white/10 text-stone-400 hover:text-stone-100 flex items-center justify-center cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {hasSavedInCloud && (
              <div className="p-3 text-xs liquid-banner-ok text-emerald-100 flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>Saved permanently in studio database. All Core Admins connect automatically.</span>
              </div>
            )}

            {settingsError && (
              <div className="p-3 text-xs liquid-banner-err text-red-100">{settingsError}</div>
            )}

            <form onSubmit={(e) => void handleSaveSettings(e)} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-stone-300 mb-1.5">
                  Hologram Tailscale Host
                </label>
                <input
                  type="text"
                  value={draftHost}
                  onChange={(e) => setDraftHost(e.target.value)}
                  placeholder={DEFAULT_TAILSCALE_HOST}
                  required
                  className="w-full px-3.5 py-2.5 text-sm font-mono liquid-input"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-300 mb-1.5">
                  Monitor Token (saved once, never needs re-entering)
                </label>
                <input
                  type="password"
                  value={draftToken}
                  onChange={(e) => setDraftToken(e.target.value)}
                  placeholder="Paste KIOSK_MONITOR_TOKEN from .monitor.env"
                  autoComplete="off"
                  className="w-full px-3.5 py-2.5 text-sm font-mono liquid-input"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-300 mb-1.5">
                  Kiosk Default Aspect Ratio (auto-fits when live)
                </label>
                <div className="inline-flex items-center p-1 liquid-segmented text-xs">
                  {(['16:9', '16:10', '9:16'] as const).map((ratio) => (
                    <button
                      key={ratio}
                      type="button"
                      onClick={() => setDraftRatio(ratio)}
                      className={`px-3 py-1 rounded-full cursor-pointer transition-colors ${
                        draftRatio === ratio
                          ? 'liquid-segment-active font-semibold'
                          : 'text-stone-400 hover:text-stone-200'
                      }`}
                    >
                      {ratio}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-amber-200/10">
                <button
                  type="button"
                  onClick={() => void handleCopyOrigin()}
                  className="px-3 py-1.5 text-xs font-medium liquid-btn-dark inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                >
                  {copiedOrigin ? (
                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="w-3.5 h-3.5 text-amber-400" />
                  )}
                  <span>{copiedOrigin ? 'Copied Origin' : 'Copy App Origin'}</span>
                </button>

                <button
                  type="submit"
                  disabled={savingSettings}
                  className="px-4 py-2 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {savingSettings && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{savingSettings ? 'Saving...' : 'Save Permanently'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

    </div>
  );
};
