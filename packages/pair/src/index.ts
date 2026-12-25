// 显式具名导出（不用 export *）：export * 会让 rollup 生成 __exportAll 运行时 helper，
// 该 helper 被提进 main 入口后，agent worker 的共享 chunk 会反向 import main，
// 导致 utilityProcess 里加载 electron-toolkit 而崩溃。
export {
  type BoxedContentKey,
  boxContentKey,
  generateContentKey,
  generatePairKeypair,
  openBoxedContentKey,
  type PairKeypair,
} from './box';
export {
  FRAME_V2_GZIP_MIN_BYTES,
  type FrameCodec,
  isIncompressibleMime,
  MAX_DECOMPRESSED_BYTES,
  openFrame,
  PairCryptoError,
  type SealFrameV2Options,
  sealFrame,
  sealFrameV2,
} from './crypto';
export { createBrowserDirectPeerFactory } from './direct/browserPeer';
export {
  CHUNK_PAYLOAD_BYTES,
  createReassembler,
  encodeChunks,
  type Reassembler,
} from './direct/chunk';
export {
  DIRECT_NEGOTIATE_TIMEOUT_MS,
  type DirectAction,
  type DirectEvent,
  type DirectPhase,
  type DirectRole,
  type DirectState,
  type DirectTransport,
  directBackoffDelay,
  initialDirectState,
  reduceDirect,
} from './direct/directSession';
export { DirectLink, type DirectLinkDeps, type DirectSignal } from './direct/link';
export { classifyNatMapping, describeCandidates, type NatMapping } from './direct/nat';
export {
  DIRECT_BUFFER_LIMIT,
  DIRECT_BULK_THRESHOLD_BYTES,
  type DirectChannelKind,
  type DirectPeer,
  type DirectPeerFactory,
  isAllowedCandidate,
  normalizeCandidate,
} from './direct/peer';
export {
  buildPairLink,
  buildPairUri,
  fromBase64Url,
  type PairInvite,
  parsePairUri,
  toBase64Url,
} from './encoding';
export {
  claimPairing,
  decodeBoxedKey,
  encodeBoxedKey,
  type HostPairResult,
  type HostPairSession,
  type PhonePairResult,
  pollHostPairing,
  startHostPairing,
} from './handshake';
export {
  adaptiveProbeTimeoutMs,
  attachHeartbeat,
  type Heartbeat,
  VISIBILITY_PROBE_MS,
} from './heartbeat';
export {
  type HedgedDialAttempt,
  HedgedDialError,
  type HedgedDialErrorCode,
  type HedgedDialOptions,
  type HedgedDialResult,
  hedgedDial,
} from './hedgedDial';
export {
  DIRECT_SIGNAL_MAX_CHARS,
  type DirectCandidate,
  type DirectCapability,
  type HostCapability,
  type HostToPhone,
  type IceServerEntry,
  isPhoneCommand,
  type LinkDropReport,
  type PairControl,
  PHONE_COMMAND_TYPES,
  type PhoneToHost,
  type PushSubscriptionJson,
} from './protocol';
export {
  backoffDelay,
  createHedgedRelaySocket,
  DEFAULT_RELAY_URL,
  HEDGED_RACE_REPLACED_GRACE_MS,
  HEDGED_WS_MAX_ATTEMPTS,
  HEDGED_WS_STAGGER_MS,
  type HedgedRelaySocketOptions,
  normalizeRelayUrl,
  type PairedDevice,
  revokePairing,
  toWebSocketUrl,
} from './relay';
export {
  batchRemoteFrames,
  createRemoteBinaryPartAssembler,
  createRemoteOrderedStream,
  createRemotePartAssembler,
  decodeBase64,
  decodeRemoteValue,
  encodeBase64,
  encodeRemoteValue,
  gunzipRemoteFrame,
  gzipRemoteJson,
  type HostToRemote,
  isHostRemoteFrame,
  isRemoteBinaryPart,
  isRemotePart,
  REMOTE_BATCH_MAX_BYTES,
  REMOTE_BATCH_MAX_FRAMES,
  REMOTE_BIN_PART_BYTES,
  REMOTE_GZIP_MIN_CHARS,
  REMOTE_PART_CHARS,
  type RemoteBatch,
  type RemoteBinaryPart,
  type RemoteBinaryPartAssembler,
  type RemoteGzip,
  type RemoteKind,
  type RemotePart,
  type RemotePartAssembler,
  type RemotePrefetchItem,
  type RemotePrefetchResult,
  type RemotePrefetchResultItem,
  type RemoteToHost,
  splitRemoteBinaryFrame,
  splitRemoteFrame,
} from './remote';
export { createFrameReplay, type FrameReplay, isReplayHello } from './replay';
export {
  createCachedHostLookup,
  FOREGROUND_STALE_HIDDEN_MS,
  isConnectStuck,
  isForegroundSocketStale,
  isMagicDnsOnly,
  type NetworkInterfaceSnapshot,
  type NudgeReason,
  networkFingerprint,
  parseLiteralHost,
  parseRelayHostCache,
  parseResolvConfNameservers,
  parseScutilGlobalNameservers,
  pickRelayConnectAddress,
  QUIC_FOREGROUND_STALE_HIDDEN_MS,
  RELAY_CONNECT_TIMEOUT_MS,
  type RelayHostAddress,
  serializeRelayHostCache,
  shouldReplaceOnNudge,
  shouldSkipRelayLookup,
  shouldUsePinnedRelaySocket,
  TAILSCALE_MAGIC_DNS,
} from './revive';
export {
  browserWebSocketFactory,
  type RelayConnectParams,
  type RelaySocketFactory,
  type RelaySocketLike,
  type RelayTransportEvent,
  type RelayTransportKind,
  type RelayTransportLane,
} from './transport';
