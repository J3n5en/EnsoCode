import type { RemoteScreenMode } from '@shared/computer/remoteScreen';

/**
 * 原生（ENSV）管线只出画面、没有音轨（`request-native-offer` 里没有 audio），
 * 所以只要用户要远端声音就必须走老 WebRTC 视频轨，声音和画面同一条连接。
 */
export function prefersNativeVideoRoute(input: {
  hasVideoDecoder: boolean;
  windowSource: boolean;
  wantAudio: boolean;
  nativeBlocked: boolean;
}): boolean {
  return input.hasVideoDecoder && !input.windowSource && !input.wantAudio && !input.nativeBlocked;
}

/**
 * 延迟或声音要求变了要换一路，中途再要一次会收到两份报价。
 * native 没有音轨：只有「打开声音」需要切回 WebRTC，关声音和改延迟都不用动它。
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
  const audioChanged = input.builtAudio !== input.remoteAudio;
  if (input.mode === 'native') return audioChanged && input.remoteAudio;
  if (input.mode !== 'webrtc') return false;
  return audioChanged || input.builtLowLatency !== input.lowLatency;
}
