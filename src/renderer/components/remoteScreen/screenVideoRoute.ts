import type { RemoteScreenMode } from '@shared/computer/remoteScreen';

/**
 * 原生（ENSV）管线负责 60–90fps 硬编画面，远端声音由独立的音频 WebRTC 通道并行回传，
 * 因此开启声音不再降级回老 WebRTC 视频轨。
 */
export function prefersNativeVideoRoute(input: {
  hasVideoDecoder: boolean;
  windowSource: boolean;
  wantAudio: boolean;
  nativeBlocked: boolean;
}): boolean {
  return input.hasVideoDecoder && !input.windowSource && !input.nativeBlocked;
}

/**
 * 延迟或声音要求变了要换一路，中途再要一次会收到两份报价。
 * native 模式下声音走独立并行通道，开关声音和改延迟都无需中断或重建视频流。
 */
export function shouldRebuildVideoRoute(input: {
  mode: RemoteScreenMode;
  linkDown: boolean;
  builtAudio: boolean;
  remoteAudio: boolean;
  builtLowLatency: boolean;
  lowLatency: boolean;
}): boolean {
  if (input.linkDown) return false;
  if (input.mode !== 'webrtc') return false;
  return input.builtAudio !== input.remoteAudio || input.builtLowLatency !== input.lowLatency;
}
