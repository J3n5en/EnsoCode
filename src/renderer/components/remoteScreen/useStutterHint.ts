import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { createStutterWatch } from './screenStutterWatch';

const SHOW_MS = 8_000;
/** 用户没理会就隔这么久再说 */
const COOLDOWN_MS = 5 * 60_000;

export interface StutterHintInput {
  videoRef: RefObject<HTMLVideoElement | null>;
  /** 眼下正用低延迟放视频，用户也看着 */
  watching: boolean;
  /** 顶部已被别的提示或面板占着 */
  blocked: boolean;
  /** 画质、帧率、尺寸或画面源；变了就重新开始看，换流时的停顿不算 */
  stream: string;
}

export function useStutterHint({ videoRef, watching, blocked, stream }: StutterHintInput) {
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
      if (watch.onFrame(frame.rtpTimestamp, frame.receiveTime) && !blockedRef.current) {
        setShown(true);
        setRest('cooldown');
        return;
      }
      handle = video.requestVideoFrameCallback(onFrame);
    };
    let handle = video.requestVideoFrameCallback(onFrame);
    return () => video.cancelVideoFrameCallback(handle);
  }, [rest, stream, videoRef, watching]);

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
