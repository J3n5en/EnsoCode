export type ScreenVideoRoute = 'direct' | 'relay';

export interface ScreenPeerSample {
  decodedFrames: number | null;
  route: ScreenVideoRoute | null;
}

export type StatsEntry = Record<string, unknown>;

export interface PeerReport {
  byId: ReadonlyMap<string, StatsEntry>;
  inbound: StatsEntry | undefined;
  transport: StatsEntry | undefined;
  /** 正在用的候选对和它两端的候选 */
  pair: StatsEntry | undefined;
  local: StatsEntry | undefined;
  remote: StatsEntry | undefined;
  route: ScreenVideoRoute | null;
}

export async function readPeerReport(pc: RTCPeerConnection): Promise<PeerReport> {
  const byId = new Map<string, StatsEntry>();
  const report = await pc.getStats();
  report.forEach((entry: StatsEntry) => {
    byId.set(String(entry.id), entry);
  });
  const entries = [...byId.values()];

  const transport = entries.find((e) => e.type === 'transport');
  const pair =
    byId.get(String(transport?.selectedCandidatePairId)) ??
    entries.find((e) => e.type === 'candidate-pair' && e.nominated && e.state === 'succeeded');
  const local = byId.get(String(pair?.localCandidateId));
  const remote = byId.get(String(pair?.remoteCandidateId));
  const ends = [local, remote]
    .map((end) => end?.candidateType)
    .filter((type) => typeof type === 'string');

  return {
    byId,
    inbound: entries.find((e) => e.type === 'inbound-rtp' && e.kind === 'video'),
    transport,
    pair,
    local,
    remote,
    route: ends.length === 0 ? null : ends.includes('relay') ? 'relay' : 'direct',
  };
}

/** 解码帧数只能从这里读：iOS 上 WebRTC 视频的 getVideoPlaybackQuality().totalVideoFrames 恒为 0 */
export async function readScreenPeerStats(pc: RTCPeerConnection): Promise<ScreenPeerSample> {
  const { inbound, route } = await readPeerReport(pc);
  return {
    decodedFrames: typeof inbound?.framesDecoded === 'number' ? inbound.framesDecoded : null,
    route,
  };
}
