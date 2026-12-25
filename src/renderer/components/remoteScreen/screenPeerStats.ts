export type ScreenVideoRoute = 'direct' | 'relay';

export interface ScreenPeerSample {
  decodedFrames: number | null;
  route: ScreenVideoRoute | null;
}

type StatsEntry = Record<string, unknown>;

/** 解码帧数只能从这里读：iOS 上 WebRTC 视频的 getVideoPlaybackQuality().totalVideoFrames 恒为 0 */
export async function readScreenPeerStats(pc: RTCPeerConnection): Promise<ScreenPeerSample> {
  const byId = new Map<string, StatsEntry>();
  const report = await pc.getStats();
  report.forEach((entry: StatsEntry) => {
    byId.set(String(entry.id), entry);
  });
  const entries = [...byId.values()];

  const inbound = entries.find((e) => e.type === 'inbound-rtp' && e.kind === 'video');
  const decodedFrames = typeof inbound?.framesDecoded === 'number' ? inbound.framesDecoded : null;

  const selectedId = entries.find((e) => e.type === 'transport')?.selectedCandidatePairId;
  const pair =
    byId.get(String(selectedId)) ??
    entries.find((e) => e.type === 'candidate-pair' && e.nominated && e.state === 'succeeded');
  const ends = [pair?.localCandidateId, pair?.remoteCandidateId]
    .map((id) => byId.get(String(id))?.candidateType)
    .filter((type) => typeof type === 'string');
  const route = ends.length === 0 ? null : ends.includes('relay') ? 'relay' : 'direct';

  return { decodedFrames, route };
}
