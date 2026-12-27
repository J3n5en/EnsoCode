import {
  REMOTE_SCREEN_QUALITY_PRESETS,
  type RemoteScreenQualityOptions,
} from '@shared/computer/remoteScreen';
import type { NetworkPath } from './screenNetworkStats';

export type LinkQualityTier = 'lan' | 'p2p' | 'relay';

export function classifyLinkTier(
  path: NetworkPath | null | undefined,
  route: 'direct' | 'relay' | null
): LinkQualityTier | null {
  if (path?.kind === 'lan') return 'lan';
  if (path?.kind === 'public' || path?.kind === 'direct') return 'p2p';
  if (path?.kind === 'relay') return 'relay';
  if (route === 'direct') return 'p2p';
  if (route === 'relay') return 'relay';
  return null;
}

/**
 * 按当前传输链路自动选择最匹配的画质档位：
 * - 局域网直连（LAN）：4K 60fps 原画
 * - 公网直连（P2P）：2K 30fps 超清
 * - 经中继（Relay）：1080p 15fps 均衡
 */
export function pickLinkQualityPreset(tier: LinkQualityTier): RemoteScreenQualityOptions {
  if (tier === 'lan') {
    return { maxWidth: 3840, maxHeight: 2160, fps: 60, quality: 94 };
  }
  if (tier === 'p2p') {
    const hd = REMOTE_SCREEN_QUALITY_PRESETS.find((p) => p.id === 'hd');
    return {
      maxWidth: hd?.maxWidth ?? 2560,
      maxHeight: hd?.maxHeight ?? 1600,
      fps: 30,
      quality: hd?.quality ?? 90,
    };
  }
  const balanced = REMOTE_SCREEN_QUALITY_PRESETS.find((p) => p.id === 'balanced');
  return {
    maxWidth: balanced?.maxWidth ?? 1920,
    maxHeight: balanced?.maxHeight ?? 1200,
    fps: balanced?.fps ?? 15,
    quality: balanced?.quality ?? 82,
  };
}

/** 采样到的链路没变就不要重新 setState，免得每次采样都推一次画质 */
export function sameLinkPath(a: NetworkPath | null, b: NetworkPath | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'relay' && b.kind === 'relay') return true;
  if (a.kind === 'relay' || b.kind === 'relay') return false;
  return a.protocol === b.protocol && a.desktopIp === b.desktopIp && a.phoneIp === b.phoneIp;
}
