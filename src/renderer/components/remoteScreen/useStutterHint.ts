import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { readPeerReport } from './screenPeerStats';
import { createStutterWatch } from './screenStutterWatch';

const CHECK_MS = 2_000;
const SHOW_MS = 8_000;
/** 用户没理会就隔这么久再说 */
const COOLDOWN_MS = 5 * 60_000;

export interface StutterHintInput {
  videoRef: RefObject<HTMLVideoElement | null>;
  peerRef: RefObject<RTCPeerConnection | null>;
  /** 眼下正用低延迟放视频，用户也看着 */
  watching: boolean;
  /** 顶部已被别的提示或面板占着 */
  blocked: boolean;
  /** 画质、帧率、尺寸或画面源；变了就重新开始看，换流时的停顿不算 */
  stream: string;
}

export function useStutterHint({ videoRef, peerRef, watching, blocked, stream }: StutterHintInput) {
  const [shown, setShown] = useState(false);
  const [rest, setRest] = useState<'none' | 'cooldown' | 'session'>('none');
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;

  // 不用看的时候一帧都不看，省电
  // biome-ignore lint/correctness/useExhaustiveDependencies: stream 变了要从头看
  useEffect(() => {
    const video = videoRef.current;
    if (!watching || rest !== 'none' || !video?.requestVideoFrameCallback) return;
    const watch = createStutterWatch();
    const onFrame = (_now: number, frame: VideoFrameCallbackMetadata) => {
      watch.onFrame(frame.rtpTimestamp, frame.receiveTime);
      handle = video.requestVideoFrameCallback(onFrame);
    };
    let handle = video.requestVideoFrameCallback(onFrame);
    let stopped = false;
    const check = async () => {
      const peer = peerRef.current;
      const inbound = peer && (await readPeerReport(peer).catch(() => null))?.inbound;
      if (stopped) return;
      const stuttering = watch.settle(
        inbound?.bytesReceived as number | undefined,
        inbound?.framesDecoded as number | undefined
      );
      if (!stuttering || blockedRef.current) return;
      setShown(true);
      setRest('cooldown');
    };
    const timer = setInterval(() => void check(), CHECK_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
      video.cancelVideoFrameCallback(handle);
    };
  }, [peerRef, rest, stream, videoRef, watching]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 换了流，之前那句话就过时了
  useEffect(() => () => setShown(false), [stream, watching]);

  useEffect(() => {
    if (!shown) return;
    const timer = setTimeout(() => setShown(false), SHOW_MS);
    return () => clearTimeout(timer);
  }, [shown]);

  useEffect(() => {
    if (rest !== 'cooldown') return;
    const timer = setTimeout(() => setRest('none'), COOLDOWN_MS);
    return () => clearTimeout(timer);
  }, [rest]);

  /** 用户不想看到它：这次控屏不再提 */
  const dismiss = useCallback(() => {
    setShown(false);
    setRest('session');
  }, []);

  return { shown: shown && !blocked, dismiss };
}
