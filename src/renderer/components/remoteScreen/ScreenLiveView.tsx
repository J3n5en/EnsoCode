import {
  clamp01,
  clientPointToNormalizedContain,
  normalizedToContainPosition,
  parseRemoteScreenQualityOptions,
  REMOTE_SCREEN_DEFAULTS,
  REMOTE_SCREEN_QUALITY_PRESETS,
  type RemoteScreenEvent,
  type RemoteScreenFrame,
  type RemoteScreenInputCommand,
  type RemoteScreenMode,
  type RemoteScreenModifier,
  type RemoteScreenQualityOptions,
  type RemoteScreenSource,
  type RemoteScreenSourceList,
} from '@shared/computer/remoteScreen';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  CornerDownLeft,
  Delete,
  Keyboard,
  Loader2,
  Maximize2,
  Minimize2,
  Monitor,
  MousePointer2,
  RefreshCw,
  Send,
  Touchpad,
  Wifi,
  X,
} from 'lucide-react';
import {
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { Z_INDEX } from '@/lib/z-index';

export interface ScreenLiveViewProps {
  minimized: boolean;
  onMinimize: () => void;
  onExpand: () => void;
  onClose: () => void;
}

type ConnectionPhase =
  | 'connecting'
  | 'live'
  | 'disabled'
  | 'permission-denied'
  | 'error'
  | 'stopped';

interface TapFeedback {
  id: number;
  fx: number;
  fy: number;
  kind: 'tap' | 'rightClick';
}

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }];
const LONG_PRESS_MS = 450;
const DOUBLE_TAP_MS = 280;
const DRAG_THRESHOLD_PX = 10;
const MOVE_THROTTLE_MS = 45;
const SCROLL_THROTTLE_MS = 45;
const WEBRTC_CONNECT_MS = 8_000;
const WEBRTC_KEEPALIVE_MS = 30_000;
const QUALITY_STORAGE_KEY = 'enso-remote-screen-quality';

const RESOLUTION_CHOICES: ReadonlyArray<{ label: string; maxWidth: number; maxHeight: number }> = [
  { label: '720p', maxWidth: 1280, maxHeight: 800 },
  { label: '1080p', maxWidth: 1920, maxHeight: 1200 },
  { label: '2K', maxWidth: 2560, maxHeight: 1600 },
  { label: '4K', maxWidth: 3840, maxHeight: 2160 },
];
const FPS_CHOICES = [8, 15, 24, 30, 60] as const;
const JPEG_QUALITY_CHOICES = [68, 82, 92] as const;

function loadStoredQuality(): RemoteScreenQualityOptions {
  const fallback: RemoteScreenQualityOptions = {
    maxWidth: REMOTE_SCREEN_DEFAULTS.maxWidth,
    maxHeight: REMOTE_SCREEN_DEFAULTS.maxHeight,
    fps: REMOTE_SCREEN_DEFAULTS.fps,
    quality: REMOTE_SCREEN_DEFAULTS.quality,
  };
  try {
    const raw = localStorage.getItem(QUALITY_STORAGE_KEY);
    if (!raw) return fallback;
    return parseRemoteScreenQualityOptions(JSON.parse(raw), fallback) ?? fallback;
  } catch {
    return fallback;
  }
}

function saveStoredQuality(opts: RemoteScreenQualityOptions): void {
  try {
    localStorage.setItem(QUALITY_STORAGE_KEY, JSON.stringify(opts));
  } catch {}
}

function resolutionShortLabel(maxWidth: number): string {
  if (maxWidth >= 3200) return '4K';
  if (maxWidth >= 2200) return '2K';
  if (maxWidth >= 1600) return '1080p';
  return '720p';
}

const MODIFIER_BUTTONS: Array<{ id: RemoteScreenModifier; label: string }> = [
  { id: 'cmd', label: 'Cmd' },
  { id: 'ctrl', label: 'Ctrl' },
  { id: 'alt', label: 'Alt' },
  { id: 'shift', label: 'Shift' },
];

export function ScreenLiveView({ minimized, onMinimize, onExpand, onClose }: ScreenLiveViewProps) {
  const { t } = useI18n();
  const api = window.electronAPI?.remoteScreen;

  const [phase, setPhase] = useState<ConnectionPhase>('connecting');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [sources, setSources] = useState<RemoteScreenSourceList | null>(null);
  const [activeSourceId, setActiveSourceId] = useState<string | null>(null);
  const [mode, setMode] = useState<RemoteScreenMode>('idle');
  const [videoSize, setVideoSize] = useState<{ width: number; height: number } | null>(null);
  const [frameSize, setFrameSize] = useState<{ width: number; height: number }>({
    width: 1280,
    height: 720,
  });
  const [frameSrc, setFrameSrc] = useState<string | null>(null);
  const [latestSeq, setLatestSeq] = useState<number>(0);

  // Interactive mobile control states
  const [trackpadMode, setTrackpadMode] = useState(false);
  const [cursor, setCursor] = useState<{ fx: number; fy: number }>({ fx: 0.5, fy: 0.5 });
  const cursorRef = useRef<{ fx: number; fy: number }>({ fx: 0.5, fy: 0.5 });
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [qualityOpen, setQualityOpen] = useState(false);
  const [qualityOpts, setQualityOpts] = useState<RemoteScreenQualityOptions>(loadStoredQuality);
  const qualityOptsRef = useRef<RemoteScreenQualityOptions>(qualityOpts);
  qualityOptsRef.current = qualityOpts;
  const [modifiers, setModifiers] = useState<RemoteScreenModifier[]>([]);
  const [textDraft, setTextDraft] = useState('');
  const [tapFeedback, setTapFeedback] = useState<TapFeedback | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });

  const stageRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const connectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const pendingRemoteIceRef = useRef<RTCIceCandidateInit[]>([]);
  const decodingRef = useRef(false);
  const pendingFrameRef = useRef<RemoteScreenFrame | null>(null);
  const lastAckedSeqRef = useRef(0);
  const ackFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  // Gesture state refs
  const pointerDownRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    startFx: number;
    startFy: number;
    moved: boolean;
    longPressed: boolean;
    points: Array<{ fx: number; fy: number }>;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const lastTapRef = useRef<{ at: number; x: number; y: number } | null>(null);
  const lastMoveSentRef = useRef(0);
  const scrollDragRef = useRef<{ pointerId: number; lastY: number; lastSentAt: number } | null>(
    null
  );

  const sendInput = useCallback(
    (command: RemoteScreenInputCommand) => {
      const sid = sessionIdRef.current;
      if (!sid || !api) return;
      void api
        .input(sid, command)
        .then((res) => {
          if (res && !res.ok) {
            console.warn('[remote-screen] input rejected:', command.kind, res.error);
          }
        })
        .catch(() => undefined);
    },
    [api]
  );

  const showRipple = useCallback((fx: number, fy: number, kind: 'tap' | 'rightClick') => {
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    setTapFeedback({ id: Date.now(), fx, fy, kind });
    feedbackTimerRef.current = setTimeout(() => setTapFeedback(null), 500);
  }, []);

  const teardownPeer = useCallback(
    (notifyHost: boolean, reason?: string) => {
      if (connectTimerRef.current) {
        clearTimeout(connectTimerRef.current);
        connectTimerRef.current = null;
      }
      const pc = pcRef.current;
      pcRef.current = null;
      pendingRemoteIceRef.current = [];
      if (pc) {
        pc.ontrack = null;
        pc.onicecandidate = null;
        pc.oniceconnectionstatechange = null;
        pc.onconnectionstatechange = null;
        try {
          pc.close();
        } catch {}
      }
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
      setMode((prev) => (prev === 'webrtc' ? 'jpeg' : prev));
      const sid = sessionIdRef.current;
      if (notifyHost && sid && api) {
        void api
          .signal({ kind: 'downgrade', sessionId: sid, reason: reason ?? 'client-downgrade' })
          .catch(() => undefined);
      }
    },
    [api]
  );

  const markVideoPlaying = useCallback(() => {
    if (connectTimerRef.current) {
      clearTimeout(connectTimerRef.current);
      connectTimerRef.current = null;
    }
    const video = videoRef.current;
    if (video && video.videoWidth > 0 && video.videoHeight > 0) {
      setVideoSize({ width: video.videoWidth, height: video.videoHeight });
    }
    setMode('webrtc');
    setPhase('live');
  }, []);

  const rememberVideoSize = useCallback(() => {
    const video = videoRef.current;
    if (!video || video.videoWidth <= 0 || video.videoHeight <= 0) return;
    setVideoSize({ width: video.videoWidth, height: video.videoHeight });
  }, []);

  const armConnectTimer = useCallback(() => {
    if (connectTimerRef.current) clearTimeout(connectTimerRef.current);
    connectTimerRef.current = setTimeout(() => {
      connectTimerRef.current = null;
      teardownPeer(true, 'connect-timeout');
    }, WEBRTC_CONNECT_MS);
  }, [teardownPeer]);

  const ackFrame = useCallback(
    (sessionId: string, seq: number) => {
      if (seq <= lastAckedSeqRef.current) return;
      lastAckedSeqRef.current = seq;
      api?.ack(sessionId, seq);
    },
    [api]
  );

  const applyFrame = useCallback(
    (frame: RemoteScreenFrame) => {
      decodingRef.current = true;
      setFrameSize({ width: frame.width, height: frame.height });
      setLatestSeq(frame.seq);
      setFrameSrc(`data:${frame.mimeType};base64,${frame.data}`);
      setPhase('live');
      setMode((prev) => (prev === 'idle' ? 'jpeg' : prev));
      if (ackFallbackTimerRef.current) clearTimeout(ackFallbackTimerRef.current);
      // Fallback ack timer so headless/non-decoding environments never stall backpressure
      ackFallbackTimerRef.current = setTimeout(() => {
        decodingRef.current = false;
        ackFrame(frame.sessionId, frame.seq);
        const queued = pendingFrameRef.current;
        if (queued) {
          pendingFrameRef.current = null;
          applyFrame(queued);
        }
      }, 220);
    },
    [ackFrame]
  );

  const handleImageLoaded = useCallback(() => {
    if (ackFallbackTimerRef.current) {
      clearTimeout(ackFallbackTimerRef.current);
      ackFallbackTimerRef.current = null;
    }
    decodingRef.current = false;
    const sid = sessionIdRef.current;
    if (sid && latestSeq > 0) ackFrame(sid, latestSeq);
    const queued = pendingFrameRef.current;
    if (queued) {
      pendingFrameRef.current = null;
      applyFrame(queued);
    }
  }, [ackFrame, applyFrame, latestSeq]);

  const handleWebRtcOffer = useCallback(
    async (sessionId: string, sdp: string) => {
      if (!api || typeof RTCPeerConnection === 'undefined') return;
      if (sessionIdRef.current !== sessionId) return;
      teardownPeer(false);
      armConnectTimer();
      try {
        const pc = new RTCPeerConnection({ iceServers: DEFAULT_ICE_SERVERS });
        pcRef.current = pc;

        pc.ontrack = (ev) => {
          if (pcRef.current !== pc || !mountedRef.current) return;
          const stream = ev.streams[0] ?? new MediaStream([ev.track]);
          const video = videoRef.current;
          if (video) {
            video.srcObject = stream;
            void video.play().catch(() => undefined);
          }
        };

        pc.onicecandidate = (ev) => {
          if (pcRef.current !== pc || !ev.candidate) return;
          void api
            .signal({
              kind: 'ice',
              sessionId,
              candidate: ev.candidate.candidate,
              sdpMid: ev.candidate.sdpMid ?? null,
              sdpMLineIndex: ev.candidate.sdpMLineIndex ?? null,
            })
            .catch(() => undefined);
        };

        const checkState = () => {
          if (pcRef.current !== pc) return;
          const ice = pc.iceConnectionState;
          const conn = pc.connectionState;
          if (ice === 'failed' || conn === 'failed' || ice === 'closed' || conn === 'closed') {
            teardownPeer(true, 'ice-failed');
          } else if (ice === 'disconnected' || conn === 'disconnected') {
            teardownPeer(true, 'ice-disconnected');
          }
        };
        pc.oniceconnectionstatechange = checkState;
        pc.onconnectionstatechange = checkState;

        await pc.setRemoteDescription({ type: 'offer', sdp });
        if (pcRef.current !== pc) return;
        for (const candidate of pendingRemoteIceRef.current) {
          await pc.addIceCandidate(candidate).catch(() => undefined);
        }
        pendingRemoteIceRef.current = [];

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (pcRef.current !== pc || !answer.sdp) return;
        await api.signal({ kind: 'answer', sessionId, sdp: answer.sdp });
      } catch {
        teardownPeer(true, 'answer-failed');
      }
    },
    [api, armConnectTimer, teardownPeer]
  );

  const refreshSources = useCallback(async () => {
    if (!api) return { ok: false as const, unsupported: true };
    try {
      const list = await api.listSources();
      if (mountedRef.current) setSources(list);
      if (list.supported === false) {
        return { ok: false as const, unsupported: true };
      }
      return { ok: true as const, list };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const unsupported = /no handler registered/i.test(msg);
      return { ok: false as const, unsupported, error: msg };
    }
  }, [api]);

  const connect = useCallback(
    async (requestedSourceId?: string) => {
      if (!api) {
        setPhase('error');
        setErrorMessage(t('Remote screen streaming is unavailable on this host.'));
        return;
      }
      setPhase('connecting');
      setErrorMessage(null);
      teardownPeer(false);

      if (sessionIdRef.current) {
        const prev = sessionIdRef.current;
        sessionIdRef.current = null;
        await api.stop(prev).catch(() => undefined);
      }

      const listed = await refreshSources();
      if (!mountedRef.current) return;
      if (!listed.ok) {
        setPhase('error');
        setErrorMessage(
          listed.unsupported
            ? t('Remote screen control is only available on the desktop app.')
            : (listed.error ?? t('Remote screen streaming is unavailable on this host.'))
        );
        return;
      }
      const list = listed.list;
      if (!list.enabled) {
        setPhase('disabled');
        return;
      }
      if (!list.permissionGranted) {
        setPhase('permission-denied');
        return;
      }

      try {
        const q = qualityOptsRef.current;
        const res = await api.start({
          sourceId: requestedSourceId ?? activeSourceId ?? 'primary',
          maxWidth: q.maxWidth,
          maxHeight: q.maxHeight,
          fps: q.fps,
          quality: q.quality,
          preferWebRtc: true,
        });
        if (!mountedRef.current) {
          if (res.ok) void api.stop(res.sessionId).catch(() => undefined);
          return;
        }
        if (!res.ok) {
          if (res.code === 'disabled') setPhase('disabled');
          else if (res.code === 'permission-denied') setPhase('permission-denied');
          else if (res.code === 'unsupported') {
            setPhase('error');
            setErrorMessage(t('Remote screen control is only available on the desktop app.'));
          } else {
            setPhase('error');
            setErrorMessage(res.error);
          }
          return;
        }
        sessionIdRef.current = res.sessionId;
        lastAckedSeqRef.current = 0;
        setActiveSourceId(res.sourceId);
        setFrameSize({ width: res.width, height: res.height });
        setMode('jpeg');
        setPhase('live');

        // Attempt WebRTC upgrade asynchronously while JPEG frames render immediately
        if (typeof RTCPeerConnection !== 'undefined') {
          armConnectTimer();
          void api
            .signal({
              kind: 'request-offer',
              sessionId: res.sessionId,
              iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
            })
            .catch(() => undefined);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setPhase('error');
        setErrorMessage(err instanceof Error ? err.message : String(err));
      }
    },
    [activeSourceId, api, armConnectTimer, refreshSources, t, teardownPeer]
  );

  const connectRef = useRef(connect);
  connectRef.current = connect;
  const applyFrameRef = useRef(applyFrame);
  applyFrameRef.current = applyFrame;
  const handleWebRtcOfferRef = useRef(handleWebRtcOffer);
  handleWebRtcOfferRef.current = handleWebRtcOffer;
  const teardownPeerRef = useRef(teardownPeer);
  teardownPeerRef.current = teardownPeer;

  useEffect(() => {
    if (mode !== 'webrtc') return;
    const timer = setInterval(() => {
      const sid = sessionIdRef.current;
      if (!sid) return;
      api?.ack(sid, Math.max(0, lastAckedSeqRef.current));
    }, WEBRTC_KEEPALIVE_MS);
    return () => clearInterval(timer);
  }, [api, mode]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const onPlaying = () => markVideoPlaying();
    const onResize = () => rememberVideoSize();
    video.addEventListener('playing', onPlaying);
    video.addEventListener('loadeddata', onPlaying);
    video.addEventListener('resize', onResize);
    return () => {
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('loadeddata', onPlaying);
      video.removeEventListener('resize', onResize);
    };
  }, [markVideoPlaying, rememberVideoSize]);

  const tRef = useRef(t);
  tRef.current = t;

  // Subscribe to host frames & lifecycle/WebRTC events
  useEffect(() => {
    mountedRef.current = true;
    const remoteScreenApi = window.electronAPI?.remoteScreen;
    if (!remoteScreenApi) return;
    const offFrame = remoteScreenApi.onFrame((frame) => {
      if (!mountedRef.current || frame.sessionId !== sessionIdRef.current) return;
      if (decodingRef.current) {
        // Single-slot latest-frame-wins while previous JPEG is decoding
        pendingFrameRef.current = frame;
        return;
      }
      applyFrameRef.current(frame);
    });
    const offEvent = remoteScreenApi.onEvent((ev: RemoteScreenEvent) => {
      if (!mountedRef.current) return;
      if (ev.sessionId && sessionIdRef.current && ev.sessionId !== sessionIdRef.current) return;
      switch (ev.kind) {
        case 'started':
          setActiveSourceId(ev.sourceId);
          setFrameSize({ width: ev.width, height: ev.height });
          setMode(ev.mode);
          setPhase('live');
          return;
        case 'source-changed':
          setActiveSourceId(ev.sourceId);
          setFrameSize({ width: ev.width, height: ev.height });
          return;
        case 'webrtc-offer':
          void handleWebRtcOfferRef.current(ev.sessionId, ev.sdp);
          return;
        case 'webrtc-ice': {
          const candidate: RTCIceCandidateInit = {
            candidate: ev.candidate,
            sdpMid: ev.sdpMid ?? undefined,
            sdpMLineIndex: ev.sdpMLineIndex ?? undefined,
          };
          const pc = pcRef.current;
          if (pc?.remoteDescription) {
            void pc.addIceCandidate(candidate).catch(() => undefined);
          } else {
            pendingRemoteIceRef.current.push(candidate);
          }
          return;
        }
        case 'webrtc-downgrade':
          teardownPeerRef.current(false);
          setMode('jpeg');
          return;
        case 'stopped':
          teardownPeerRef.current(false);
          sessionIdRef.current = null;
          setMode('idle');
          if (ev.reason === 'disabled') {
            setPhase('disabled');
          } else {
            setPhase('stopped');
            setErrorMessage(
              ev.reason === 'host-disconnected'
                ? tRef.current('Disconnected by desktop host.')
                : (ev.detail ?? tRef.current('Remote screen session ended.'))
            );
          }
          return;
        case 'error':
          setErrorMessage(ev.message);
          return;
        case 'pulse':
          return;
      }
    });

    void connectRef.current('primary');

    return () => {
      mountedRef.current = false;
      offFrame();
      offEvent();
      if (ackFallbackTimerRef.current) clearTimeout(ackFallbackTimerRef.current);
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
      teardownPeerRef.current(false);
      const sid = sessionIdRef.current;
      sessionIdRef.current = null;
      if (sid) void remoteScreenApi.stop(sid).catch(() => undefined);
    };
  }, []);

  // Track stage box size for virtual cursor & ripple positioning
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => setStageSize({ width: el.clientWidth, height: el.clientHeight });
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const handleClose = useCallback(() => {
    const sid = sessionIdRef.current;
    sessionIdRef.current = null;
    teardownPeer(false);
    if (sid) void api?.stop(sid).catch(() => undefined);
    onClose();
  }, [api, onClose, teardownPeer]);

  const handleSwitchSource = useCallback(
    async (source: RemoteScreenSource) => {
      setSwitcherOpen(false);
      const sid = sessionIdRef.current;
      if (!sid || !api) {
        await connect(source.id);
        return;
      }
      const res = await api.switchSource(sid, source.id);
      if (res.ok) {
        setActiveSourceId(res.sourceId);
        setFrameSize({ width: res.width, height: res.height });
      }
    },
    [api, connect]
  );

  const handleApplyQuality = useCallback(
    async (patch: Partial<RemoteScreenQualityOptions>) => {
      const next: RemoteScreenQualityOptions = {
        ...qualityOptsRef.current,
        ...patch,
      };
      qualityOptsRef.current = next;
      setQualityOpts(next);
      saveStoredQuality(next);
      const sid = sessionIdRef.current;
      if (!sid || !api?.updateOptions) return;
      const res = await api.updateOptions(sid, next).catch(() => null);
      if (res?.ok && mountedRef.current) {
        setFrameSize({ width: res.width, height: res.height });
      }
    },
    [api]
  );

  const toggleModifier = useCallback((mod: RemoteScreenModifier) => {
    setModifiers((prev) =>
      prev.includes(mod) ? prev.filter((item) => item !== mod) : [...prev, mod]
    );
  }, []);

  const sendSpecialKey = useCallback(
    (key: string) => {
      sendInput({
        kind: 'key',
        key,
        ...(modifiers.length > 0 ? { modifiers } : {}),
      });
      if (modifiers.length > 0) setModifiers([]);
    },
    [modifiers, sendInput]
  );

  const handleTextSubmit = useCallback(
    (ev: FormEvent) => {
      ev.preventDefault();
      if (!textDraft) return;
      sendInput({ kind: 'text', text: textDraft });
      setTextDraft('');
    },
    [sendInput, textDraft]
  );

  const contentDims = useMemo(() => {
    if (mode === 'webrtc' && videoSize && videoSize.width > 0 && videoSize.height > 0) {
      return videoSize;
    }
    return frameSize;
  }, [frameSize, mode, videoSize]);

  const mapPointer = useCallback(
    (clientX: number, clientY: number) => {
      const rect = stageRef.current?.getBoundingClientRect();
      if (!rect) return { fx: 0.5, fy: 0.5, inside: false };
      return clientPointToNormalizedContain(
        clientX,
        clientY,
        { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        contentDims.width,
        contentDims.height
      );
    },
    [contentDims.height, contentDims.width]
  );

  const clearPointerState = useCallback(() => {
    const cur = pointerDownRef.current;
    if (cur?.timer) clearTimeout(cur.timer);
    pointerDownRef.current = null;
  }, []);

  const handleStagePointerDown = useCallback(
    (ev: ReactPointerEvent<HTMLDivElement>) => {
      if (phase !== 'live' || switcherOpen || qualityOpen) return;
      if (ev.button === 2) {
        const mapped = mapPointer(ev.clientX, ev.clientY);
        if (mapped.inside) {
          sendInput({
            kind: 'rightClick',
            fx: mapped.fx,
            fy: mapped.fy,
            ...(modifiers.length > 0 ? { modifiers } : {}),
          });
          showRipple(mapped.fx, mapped.fy, 'rightClick');
        }
        return;
      }
      try {
        ev.currentTarget.setPointerCapture?.(ev.pointerId);
      } catch {}
      const mapped = mapPointer(ev.clientX, ev.clientY);
      if (!trackpadMode && !mapped.inside) return;

      const startFx = trackpadMode ? cursorRef.current.fx : mapped.fx;
      const startFy = trackpadMode ? cursorRef.current.fy : mapped.fy;

      clearPointerState();
      const timer = setTimeout(() => {
        const cur = pointerDownRef.current;
        if (!cur || cur.pointerId !== ev.pointerId || cur.moved) return;
        cur.longPressed = true;
        sendInput({
          kind: 'rightClick',
          fx: cur.startFx,
          fy: cur.startFy,
          ...(modifiers.length > 0 ? { modifiers } : {}),
        });
        showRipple(cur.startFx, cur.startFy, 'rightClick');
        if (modifiers.length > 0) setModifiers([]);
      }, LONG_PRESS_MS);

      pointerDownRef.current = {
        pointerId: ev.pointerId,
        startX: ev.clientX,
        startY: ev.clientY,
        lastX: ev.clientX,
        lastY: ev.clientY,
        startFx,
        startFy,
        moved: false,
        longPressed: false,
        points: [{ fx: startFx, fy: startFy }],
        timer,
      };
    },
    [
      clearPointerState,
      mapPointer,
      modifiers,
      phase,
      sendInput,
      showRipple,
      switcherOpen,
      qualityOpen,
      trackpadMode,
    ]
  );

  const handleStagePointerMove = useCallback(
    (ev: ReactPointerEvent<HTMLDivElement>) => {
      const cur = pointerDownRef.current;
      if (!cur || cur.pointerId !== ev.pointerId) return;
      const dist = Math.hypot(ev.clientX - cur.startX, ev.clientY - cur.startY);
      if (!cur.moved && dist >= DRAG_THRESHOLD_PX) {
        cur.moved = true;
        if (cur.timer) {
          clearTimeout(cur.timer);
          cur.timer = null;
        }
      }
      if (!cur.moved || cur.longPressed) return;

      if (trackpadMode) {
        const rect = stageRef.current?.getBoundingClientRect();
        const w = Math.max(1, rect?.width ?? 320);
        const h = Math.max(1, rect?.height ?? 240);
        const dx = ((ev.clientX - cur.lastX) / w) * 1.4;
        const dy = ((ev.clientY - cur.lastY) / h) * 1.4;
        cur.lastX = ev.clientX;
        cur.lastY = ev.clientY;
        const next = {
          fx: clamp01(cursorRef.current.fx + dx),
          fy: clamp01(cursorRef.current.fy + dy),
        };
        cursorRef.current = next;
        setCursor(next);
        const now = Date.now();
        if (now - lastMoveSentRef.current >= MOVE_THROTTLE_MS) {
          lastMoveSentRef.current = now;
          sendInput({ kind: 'move', fx: next.fx, fy: next.fy });
        }
      } else {
        const mapped = mapPointer(ev.clientX, ev.clientY);
        cur.lastX = ev.clientX;
        cur.lastY = ev.clientY;
        if (cur.points.length < 16) {
          cur.points.push({ fx: mapped.fx, fy: mapped.fy });
        } else {
          cur.points[cur.points.length - 1] = { fx: mapped.fx, fy: mapped.fy };
        }
      }
    },
    [mapPointer, sendInput, trackpadMode]
  );

  const handleStagePointerUp = useCallback(
    (ev: ReactPointerEvent<HTMLDivElement>) => {
      const cur = pointerDownRef.current;
      if (!cur || cur.pointerId !== ev.pointerId) return;
      clearPointerState();
      if (cur.longPressed) return;

      if (cur.moved) {
        if (trackpadMode) {
          sendInput({ kind: 'move', fx: cursorRef.current.fx, fy: cursorRef.current.fy });
        } else {
          const mapped = mapPointer(ev.clientX, ev.clientY);
          const pts =
            cur.points.length >= 2
              ? [...cur.points.slice(0, -1), { fx: mapped.fx, fy: mapped.fy }]
              : [
                  { fx: cur.startFx, fy: cur.startFy },
                  { fx: mapped.fx, fy: mapped.fy },
                ];
          sendInput({
            kind: 'drag',
            fromFx: cur.startFx,
            fromFy: cur.startFy,
            toFx: mapped.fx,
            toFy: mapped.fy,
            points: pts,
          });
        }
        return;
      }

      const fx = trackpadMode ? cursorRef.current.fx : cur.startFx;
      const fy = trackpadMode ? cursorRef.current.fy : cur.startFy;
      const now = Date.now();
      const prevTap = lastTapRef.current;
      const isDouble =
        prevTap !== null &&
        now - prevTap.at <= DOUBLE_TAP_MS &&
        Math.hypot(ev.clientX - prevTap.x, ev.clientY - prevTap.y) <= 24;

      if (isDouble) {
        lastTapRef.current = null;
        sendInput({
          kind: 'doubleTap',
          fx,
          fy,
          ...(modifiers.length > 0 ? { modifiers } : {}),
        });
      } else {
        lastTapRef.current = { at: now, x: ev.clientX, y: ev.clientY };
        sendInput({
          kind: 'tap',
          fx,
          fy,
          ...(modifiers.length > 0 ? { modifiers } : {}),
        });
      }
      showRipple(fx, fy, 'tap');
      if (modifiers.length > 0) setModifiers([]);
    },
    [clearPointerState, mapPointer, modifiers, sendInput, showRipple, trackpadMode]
  );

  const handleScrollPointerDown = useCallback((ev: ReactPointerEvent<HTMLDivElement>) => {
    ev.stopPropagation();
    ev.currentTarget.setPointerCapture?.(ev.pointerId);
    scrollDragRef.current = { pointerId: ev.pointerId, lastY: ev.clientY, lastSentAt: 0 };
  }, []);

  const handleScrollPointerMove = useCallback(
    (ev: ReactPointerEvent<HTMLDivElement>) => {
      const drag = scrollDragRef.current;
      if (!drag || drag.pointerId !== ev.pointerId) return;
      ev.stopPropagation();
      const deltaY = ev.clientY - drag.lastY;
      if (Math.abs(deltaY) < 3) return;
      const now = Date.now();
      if (now - drag.lastSentAt < SCROLL_THROTTLE_MS) return;
      drag.lastY = ev.clientY;
      drag.lastSentAt = now;
      sendInput({
        kind: 'scroll',
        fx: cursor.fx,
        fy: cursor.fy,
        dx: 0,
        dy: Math.round(deltaY * 3),
      });
    },
    [cursor.fx, cursor.fy, sendInput]
  );

  const handleScrollPointerUp = useCallback((ev: ReactPointerEvent<HTMLDivElement>) => {
    if (scrollDragRef.current?.pointerId === ev.pointerId) {
      scrollDragRef.current = null;
    }
  }, []);

  const activeSourceLabel = useMemo(() => {
    if (!sources || !activeSourceId) return t('Desktop');
    const found =
      sources.displays.find((d) => d.id === activeSourceId) ??
      sources.windows.find((w) => w.id === activeSourceId);
    return found?.name ?? t('Desktop');
  }, [activeSourceId, sources, t]);

  const cursorPos = useMemo(
    () =>
      normalizedToContainPosition(
        cursor.fx,
        cursor.fy,
        stageSize.width,
        stageSize.height,
        contentDims.width,
        contentDims.height
      ),
    [contentDims.height, contentDims.width, cursor.fx, cursor.fy, stageSize.height, stageSize.width]
  );

  const ripplePos = useMemo(
    () =>
      tapFeedback
        ? normalizedToContainPosition(
            tapFeedback.fx,
            tapFeedback.fy,
            stageSize.width,
            stageSize.height,
            contentDims.width,
            contentDims.height
          )
        : null,
    [contentDims.height, contentDims.width, stageSize.height, stageSize.width, tapFeedback]
  );

  const videoVisible = mode === 'webrtc';

  return (
    <div
      data-enso="remote-screen-live"
      data-mode={mode}
      data-minimized={minimized ? 'true' : 'false'}
      className={cn(
        minimized
          ? 'fixed right-3 bottom-20 w-48 overflow-hidden rounded-xl border border-white/15 bg-black shadow-2xl'
          : 'fixed inset-0 flex flex-col bg-black text-white select-none'
      )}
      style={{ zIndex: Z_INDEX.MODAL_CONTENT }}
    >
      {/* Top bar (full view) or compact PiP header */}
      {minimized ? (
        <div className="flex items-center justify-between gap-1 bg-neutral-950/90 px-2 py-1 text-[11px] text-white">
          <button
            type="button"
            onClick={onExpand}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            aria-label={t('Expand screen preview')}
          >
            <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-400" />
            <span className="truncate font-medium">{activeSourceLabel}</span>
          </button>
          <button
            type="button"
            onClick={onExpand}
            className="rounded p-1 text-white/75 hover:bg-white/10 hover:text-white"
            aria-label={t('Expand screen preview')}
            title={t('Expand screen preview')}
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={handleClose}
            className="rounded p-1 text-white/75 hover:bg-white/10 hover:text-white"
            aria-label={t('Disconnect remote screen')}
            title={t('Disconnect remote screen')}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2 border-b border-white/10 bg-neutral-950/95 px-2.5 py-2">
          {/* Source switcher orb */}
          <button
            type="button"
            data-enso="screen-source-orb"
            onClick={() => {
              void refreshSources();
              setQualityOpen(false);
              setSwitcherOpen((v) => !v);
            }}
            className="flex min-w-0 items-center gap-1.5 rounded-full border border-white/15 bg-white/10 px-2.5 py-1 text-xs font-medium text-white hover:bg-white/15"
          >
            <span
              className={cn(
                'h-2 w-2 shrink-0 rounded-full',
                phase === 'live'
                  ? mode === 'webrtc'
                    ? 'bg-emerald-400'
                    : 'bg-sky-400'
                  : 'bg-amber-400'
              )}
            />
            <span className="max-w-[140px] truncate">{activeSourceLabel}</span>
            <span className="rounded bg-white/10 px-1 py-0.5 font-mono text-[10px] uppercase text-white/80">
              {mode === 'webrtc' ? 'WebRTC' : 'JPEG'}
            </span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-white/70" />
          </button>

          {/* Controls */}
          <div className="flex items-center gap-1">
            <button
              type="button"
              data-enso="screen-quality-toggle"
              onClick={() => {
                setSwitcherOpen(false);
                setQualityOpen((v) => !v);
              }}
              className={cn(
                'flex h-8 items-center gap-1 rounded-md px-2 font-mono text-[11px] transition-colors',
                qualityOpen
                  ? 'bg-sky-500 text-white'
                  : 'bg-white/10 text-white/85 hover:bg-white/15'
              )}
              aria-label={t('Stream quality')}
              title={t('Stream quality')}
            >
              {resolutionShortLabel(qualityOpts.maxWidth)}·{qualityOpts.fps}
            </button>
            <button
              type="button"
              data-enso="screen-trackpad-toggle"
              onClick={() => setTrackpadMode((v) => !v)}
              className={cn(
                'flex h-8 items-center gap-1 rounded-md px-2 text-xs transition-colors',
                trackpadMode
                  ? 'bg-sky-500 text-white'
                  : 'bg-white/10 text-white/80 hover:bg-white/15'
              )}
              aria-label={trackpadMode ? t('Switch to direct touch') : t('Switch to trackpad mode')}
              title={trackpadMode ? t('Switch to direct touch') : t('Switch to trackpad mode')}
            >
              {trackpadMode ? (
                <Touchpad className="h-4 w-4" />
              ) : (
                <MousePointer2 className="h-4 w-4" />
              )}
            </button>
            <button
              type="button"
              data-enso="screen-keyboard-toggle"
              onClick={() => setKeyboardOpen((v) => !v)}
              className={cn(
                'flex h-8 w-8 items-center justify-center rounded-md transition-colors',
                keyboardOpen
                  ? 'bg-sky-500 text-white'
                  : 'bg-white/10 text-white/80 hover:bg-white/15'
              )}
              aria-label={t('Toggle virtual keyboard')}
              title={t('Toggle virtual keyboard')}
            >
              <Keyboard className="h-4 w-4" />
            </button>
            <button
              type="button"
              data-enso="screen-minimize"
              onClick={onMinimize}
              className="flex h-8 w-8 items-center justify-center rounded-md bg-white/10 text-white/80 hover:bg-white/15"
              aria-label={t('Minimize to floating preview')}
              title={t('Minimize to floating preview')}
            >
              <Minimize2 className="h-4 w-4" />
            </button>
            <button
              type="button"
              data-enso="screen-disconnect"
              onClick={handleClose}
              className="flex h-8 w-8 items-center justify-center rounded-md bg-red-500/85 text-white hover:bg-red-500"
              aria-label={t('Disconnect remote screen')}
              title={t('Disconnect remote screen')}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {/* Video / JPEG Stage */}
      <div
        ref={stageRef}
        data-enso="screen-stage"
        className={cn(
          'relative flex-1 overflow-hidden bg-black',
          minimized ? 'aspect-video' : 'touch-none'
        )}
        onContextMenu={(ev) => ev.preventDefault()}
        onPointerDown={minimized ? undefined : handleStagePointerDown}
        onPointerMove={minimized ? undefined : handleStagePointerMove}
        onPointerUp={minimized ? undefined : handleStagePointerUp}
        onPointerCancel={minimized ? undefined : clearPointerState}
      >
        {minimized && (
          <button
            type="button"
            onClick={onExpand}
            className="absolute inset-0 z-10 cursor-pointer bg-transparent"
            aria-label={t('Expand screen preview')}
          />
        )}
        {/* Base JPEG layer (instant first frame + guaranteed relay fallback) */}
        {frameSrc && (
          <img
            data-enso="screen-jpeg-layer"
            data-frame-seq={latestSeq}
            src={frameSrc}
            alt={t('Remote desktop screen')}
            draggable={false}
            onLoad={handleImageLoaded}
            className={cn(
              'pointer-events-none absolute inset-0 h-full w-full object-contain',
              videoVisible && 'opacity-0'
            )}
          />
        )}

        {/* Upgrade WebRTC video layer */}
        <video
          ref={videoRef}
          data-enso="screen-video-layer"
          autoPlay
          muted
          playsInline
          className={cn(
            'pointer-events-none absolute inset-0 h-full w-full object-contain',
            // display:none 时浏览器不派发 playing，WebRTC 永远换不上去
            !videoVisible && 'opacity-0'
          )}
        />

        {/* Trackpad virtual cursor */}
        {!minimized && trackpadMode && phase === 'live' && (
          <div
            data-enso="screen-virtual-cursor"
            className="pointer-events-none absolute h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-sky-500/80 shadow"
            style={{ left: cursorPos.x, top: cursorPos.y }}
          />
        )}

        {/* Touch feedback ripple */}
        {!minimized && ripplePos && tapFeedback && (
          <div
            key={tapFeedback.id}
            className={cn(
              'pointer-events-none absolute h-8 w-8 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 animate-ping',
              tapFeedback.kind === 'rightClick' ? 'border-amber-400' : 'border-sky-400'
            )}
            style={{ left: ripplePos.x, top: ripplePos.y }}
          />
        )}

        {/* Right-edge vertical scroll strip */}
        {!minimized && phase === 'live' && (
          <div
            data-enso="screen-scroll-strip"
            title={t('Scroll strip')}
            onPointerDown={handleScrollPointerDown}
            onPointerMove={handleScrollPointerMove}
            onPointerUp={handleScrollPointerUp}
            onPointerCancel={handleScrollPointerUp}
            className="absolute inset-y-12 right-1 flex w-8 touch-none flex-col items-center justify-center rounded-full border border-white/10 bg-white/5 text-white/45 active:bg-white/15"
          >
            <ArrowUp className="h-3 w-3" />
            <div className="my-1.5 h-8 w-1 rounded-full bg-white/30" />
            <ArrowDown className="h-3 w-3" />
          </div>
        )}

        {/* Status overlays */}
        {!minimized && phase !== 'live' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/80 px-6 text-center">
            {phase === 'connecting' && (
              <>
                <Loader2 className="h-7 w-7 animate-spin text-sky-400" />
                <p className="text-sm font-medium">{t('Connecting to desktop screen…')}</p>
              </>
            )}
            {phase === 'disabled' && (
              <>
                <Monitor className="h-8 w-8 text-white/60" />
                <p className="text-sm font-semibold">{t('Remote screen control is off')}</p>
                <p className="max-w-xs text-xs text-white/70">
                  {t(
                    'Enable "Allow remote screen control" in Settings → Devices on the desktop app first.'
                  )}
                </p>
                <button
                  type="button"
                  onClick={() => void connect('primary')}
                  className="mt-1 rounded-md bg-white/15 px-3 py-1.5 text-xs font-medium hover:bg-white/25"
                >
                  {t('Retry')}
                </button>
              </>
            )}
            {phase === 'permission-denied' && (
              <>
                <Monitor className="h-8 w-8 text-amber-400" />
                <p className="text-sm font-semibold">{t('Screen Recording permission needed')}</p>
                <p className="max-w-xs text-xs text-white/70">
                  {t(
                    'Grant Screen Recording permission to EnsoCode in System Settings on the desktop host.'
                  )}
                </p>
                <button
                  type="button"
                  onClick={() => void connect('primary')}
                  className="mt-1 rounded-md bg-white/15 px-3 py-1.5 text-xs font-medium hover:bg-white/25"
                >
                  {t('Retry')}
                </button>
              </>
            )}
            {(phase === 'error' || phase === 'stopped') && (
              <>
                <Wifi className="h-7 w-7 text-white/60" />
                <p className="text-sm font-medium">
                  {errorMessage ?? t('Remote screen session ended.')}
                </p>
                <button
                  type="button"
                  onClick={() => void connect('primary')}
                  className="mt-1 rounded-md bg-sky-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-600"
                >
                  {t('Reconnect')}
                </button>
              </>
            )}
          </div>
        )}

        {/* Quality & FPS picker sheet */}
        {!minimized && qualityOpen && (
          <div
            data-enso="screen-quality-picker"
            onPointerDown={(ev) => ev.stopPropagation()}
            className="absolute top-2 right-2 z-20 w-72 rounded-xl border border-white/15 bg-neutral-950/95 p-3 shadow-2xl backdrop-blur"
          >
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-semibold text-white/85">{t('Stream quality')}</span>
              <span className="font-mono text-[10px] text-white/50">
                {qualityOpts.maxWidth}×{qualityOpts.maxHeight} · {qualityOpts.fps}fps ·{' '}
                {qualityOpts.quality}%
              </span>
            </div>
            <div className="mb-2.5 grid grid-cols-4 gap-1">
              {REMOTE_SCREEN_QUALITY_PRESETS.map((preset) => {
                const active =
                  qualityOpts.maxWidth === preset.maxWidth &&
                  qualityOpts.fps === preset.fps &&
                  qualityOpts.quality === preset.quality;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    data-enso={`screen-preset-${preset.id}`}
                    onClick={() =>
                      void handleApplyQuality({
                        maxWidth: preset.maxWidth,
                        maxHeight: preset.maxHeight,
                        fps: preset.fps,
                        quality: preset.quality,
                      })
                    }
                    className={cn(
                      'rounded-md px-1.5 py-1.5 text-center text-[11px] font-medium transition-colors',
                      active
                        ? 'bg-sky-500 text-white'
                        : 'bg-white/10 text-white/80 hover:bg-white/15'
                    )}
                  >
                    {t(preset.label)}
                  </button>
                );
              })}
            </div>
            <div className="space-y-2 border-t border-white/10 pt-2">
              <div>
                <p className="mb-1 text-[10px] font-medium text-white/55">{t('Resolution')}</p>
                <div className="grid grid-cols-4 gap-1">
                  {RESOLUTION_CHOICES.map((res) => {
                    const active = qualityOpts.maxWidth === res.maxWidth;
                    return (
                      <button
                        key={res.label}
                        type="button"
                        onClick={() =>
                          void handleApplyQuality({
                            maxWidth: res.maxWidth,
                            maxHeight: res.maxHeight,
                          })
                        }
                        className={cn(
                          'rounded py-1 font-mono text-[11px] transition-colors',
                          active
                            ? 'bg-sky-500/80 text-white'
                            : 'bg-white/10 text-white/80 hover:bg-white/15'
                        )}
                      >
                        {res.label}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div>
                <p className="mb-1 text-[10px] font-medium text-white/55">{t('Frame rate')}</p>
                <div className="grid grid-cols-5 gap-1">
                  {FPS_CHOICES.map((fps) => {
                    const active = qualityOpts.fps === fps;
                    return (
                      <button
                        key={fps}
                        type="button"
                        onClick={() => void handleApplyQuality({ fps })}
                        className={cn(
                          'rounded py-1 font-mono text-[11px] transition-colors',
                          active
                            ? 'bg-sky-500/80 text-white'
                            : 'bg-white/10 text-white/80 hover:bg-white/15'
                        )}
                      >
                        {fps}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div>
                <p className="mb-1 text-[10px] font-medium text-white/55">{t('JPEG quality')}</p>
                <div className="grid grid-cols-3 gap-1">
                  {JPEG_QUALITY_CHOICES.map((q) => {
                    const active = qualityOpts.quality === q;
                    return (
                      <button
                        key={q}
                        type="button"
                        onClick={() => void handleApplyQuality({ quality: q })}
                        className={cn(
                          'rounded py-1 font-mono text-[11px] transition-colors',
                          active
                            ? 'bg-sky-500/80 text-white'
                            : 'bg-white/10 text-white/80 hover:bg-white/15'
                        )}
                      >
                        {q}%
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Source switcher sheet */}
        {!minimized && switcherOpen && (
          <div
            data-enso="screen-source-picker"
            onPointerDown={(ev) => ev.stopPropagation()}
            className="absolute top-2 left-2 z-20 max-h-[70%] w-72 overflow-y-auto rounded-xl border border-white/15 bg-neutral-950/95 p-2 shadow-2xl backdrop-blur"
          >
            <div className="mb-1.5 flex items-center justify-between px-1.5">
              <span className="text-xs font-semibold text-white/80">{t('Displays & Windows')}</span>
              <button
                type="button"
                onClick={() => void refreshSources()}
                className="rounded p-1 text-white/70 hover:bg-white/10 hover:text-white"
                aria-label={t('Refresh sources')}
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
            </div>
            {(sources?.displays ?? []).map((display) => (
              <button
                key={display.id}
                type="button"
                onClick={() => void handleSwitchSource(display)}
                className={cn(
                  'flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs transition-colors',
                  activeSourceId === display.id
                    ? 'bg-sky-500/25 text-sky-200'
                    : 'text-white/90 hover:bg-white/10'
                )}
              >
                <span className="truncate">{display.name}</span>
                <span className="ml-2 shrink-0 font-mono text-[10px] text-white/50">
                  {display.width}×{display.height}
                </span>
              </button>
            ))}
            {(sources?.windows.length ?? 0) > 0 && (
              <div className="mt-2 border-t border-white/10 pt-2">
                <p className="mb-1 px-1.5 text-[10px] font-semibold uppercase tracking-wide text-white/50">
                  {t('Windows')}
                </p>
                {sources?.windows.map((win) => (
                  <button
                    key={win.id}
                    type="button"
                    onClick={() => void handleSwitchSource(win)}
                    className={cn(
                      'flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs transition-colors',
                      activeSourceId === win.id
                        ? 'bg-sky-500/25 text-sky-200'
                        : 'text-white/85 hover:bg-white/10'
                    )}
                  >
                    <span className="truncate">{win.name}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Compact virtual laptop keyboard / modifier toolbar */}
      {!minimized && keyboardOpen && (
        <div
          data-enso="screen-keyboard-bar"
          className="border-t border-white/10 bg-neutral-950/95 px-2 py-2"
        >
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => sendSpecialKey('Escape')}
              className="rounded bg-white/10 px-2 py-1 text-xs font-medium hover:bg-white/20"
            >
              Esc
            </button>
            <button
              type="button"
              onClick={() => sendSpecialKey('Tab')}
              className="rounded bg-white/10 px-2 py-1 text-xs font-medium hover:bg-white/20"
            >
              Tab
            </button>
            {MODIFIER_BUTTONS.map((mod) => {
              const active = modifiers.includes(mod.id);
              return (
                <button
                  key={mod.id}
                  type="button"
                  onClick={() => toggleModifier(mod.id)}
                  className={cn(
                    'rounded px-2 py-1 text-xs font-medium transition-colors',
                    active ? 'bg-sky-500 text-white' : 'bg-white/10 text-white/85 hover:bg-white/20'
                  )}
                >
                  {mod.label}
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => sendSpecialKey('Backspace')}
              className="rounded bg-white/10 px-2 py-1 text-xs hover:bg-white/20"
              aria-label="Backspace"
            >
              <Delete className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => sendSpecialKey('Enter')}
              className="rounded bg-white/10 px-2 py-1 text-xs hover:bg-white/20"
              aria-label="Enter"
            >
              <CornerDownLeft className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="mt-1.5 flex items-center gap-1.5">
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => sendSpecialKey('ArrowLeft')}
                className="rounded bg-white/10 p-1.5 hover:bg-white/20"
                aria-label="ArrowLeft"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => sendSpecialKey('ArrowUp')}
                className="rounded bg-white/10 p-1.5 hover:bg-white/20"
                aria-label="ArrowUp"
              >
                <ArrowUp className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => sendSpecialKey('ArrowDown')}
                className="rounded bg-white/10 p-1.5 hover:bg-white/20"
                aria-label="ArrowDown"
              >
                <ArrowDown className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => sendSpecialKey('ArrowRight')}
                className="rounded bg-white/10 p-1.5 hover:bg-white/20"
                aria-label="ArrowRight"
              >
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>
            <form onSubmit={handleTextSubmit} className="flex min-w-0 flex-1 items-center gap-1">
              <input
                type="text"
                value={textDraft}
                onChange={(ev) => setTextDraft(ev.target.value)}
                placeholder={t('Type text to send…')}
                className="h-8 min-w-0 flex-1 rounded-md border border-white/15 bg-white/10 px-2.5 text-xs text-white placeholder:text-white/45 focus:border-sky-400 focus:outline-none"
              />
              <button
                type="submit"
                disabled={!textDraft}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-sky-500 text-white disabled:opacity-40"
                aria-label={t('Send text')}
              >
                <Send className="h-3.5 w-3.5" />
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
