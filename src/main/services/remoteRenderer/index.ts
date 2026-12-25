import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  decodeRemoteValue,
  encodeBase64,
  encodeRemoteValue,
  type HostToRemote,
  type RemotePrefetchItem,
  type RemotePrefetchResultItem,
  type RemoteToHost,
} from '@enso/pair';
import { app, type IpcEvent, type IpcInvokeEvent, images, ipcMain } from '@platform';
import {
  PREFETCH_READ_CHANNELS,
  RemoteReadCache,
  takeRemoteMarks,
  writeSeedOf,
} from '@shared/remoteDelta';
import { compactRemoteWireResult, expandRemoteWireResult } from '@shared/remoteWireCompact';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { getSourceAuthorityRegistry } from '../../ipc/agent';
import { readSettings, releaseOrphanedHolds, settingsRevision } from '../../ipc/settings';
import { isAppQuitting } from '../appQuitWatchdog';
import { writeJsonAtomic } from '../bots/files';
import { handleLocalImageRequest } from '../localImageProtocol';
import { isPairHeadless, setPairHeadless } from '../pairSessionHost';
import { localMainContents } from '../renderers';
import { localUi } from '../uiHost';
import { bundleManifest, downloadEstimate, readRendererAsset, rendererBuildId } from './assets';
import { isRemoteChannelAllowed } from './channels';
import { withoutConversations } from './conversationSync';
import { type RemoteLink, setRemoteHostHooks } from './hostHooks';
import { RemoteIdempotencyCache } from './idempotency';
import { shrinkRemoteAvatar } from './imageShrink';
import { installIpcRegistry, registeredHandler, registeredListeners } from './ipcRegistry';
import { resumeGrace } from './resumeGrace';
import { trimSecretaryResult } from './secretaryTrim';
import { redactSecrets, resolveProviderProbeSecret, restoreSecrets } from './secrets';
import {
  addRemoteSender,
  getRemoteSender,
  hasRemoteMain,
  primeSecretaryRereads,
  RemoteSender,
  remoteLeaderId,
  remoteSenderById,
  remoteSenders,
  staleRemoteSenders,
} from './senders';
import { SETTINGS_KEY, SETTINGS_REV_FIELD } from './settingsSync';

/** 秘书清单由 IPC 注册处注入（避免与 secretary/ipc 模块成环）；未注入时 prime 是空操作 */
let secretaryIdProvider: () => readonly string[] = () => [];

export function setRemoteSecretaryIdProvider(provider: () => readonly string[]): void {
  secretaryIdProvider = provider;
}

const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const MAX_LOCAL_IMAGE_BYTES = 25 * 1024 * 1024;
const REMOTE_READ_CACHE_MAX_CHARS = 4 * 1024 * 1024;

export type { RemoteLink };

const graceTimers = new Map<number, NodeJS.Timeout>();
const leaderSent = new Map<number, boolean>();
/** 跨断连/强杀重连的 clientMsgId 幂等表，防止重试造成重复用户回合；setup 时换成落盘的一份 */
let invokeIdempotency = new RemoteIdempotencyCache();
const DELIVERED_FILE = 'remote-delivered-messages.json';
/** 只有投递用户消息的通道需要跨连接去重，其余调用不占用这张表 */
const DEDUPED_CHANNELS: ReadonlySet<string> = new Set([
  IPC_CHANNELS.AGENT_PROMPT,
  IPC_CHANNELS.AGENT_STEER,
]);

function persistentIdempotency(): RemoteIdempotencyCache {
  const file = join(app.getPath('userData'), DELIVERED_FILE);
  return new RemoteIdempotencyCache({
    store: {
      load: () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []),
      save: (entries) => writeJsonAtomic(file, entries),
    },
  });
}

const readHash = (json: string): string =>
  createHash('sha1').update(json).digest('base64url').slice(0, 22);

/** 只读结果按内容 hash 缓存（已脱敏），各远端共用；总字符数收紧至 4M，超出按 LRU 淘汰，最近一份大包（会话表基线）始终保留 */
const readCache = new RemoteReadCache(readHash, REMOTE_READ_CACHE_MAX_CHARS);

const CONV_BASELINE_FILE = 'remote-conversations-baseline.json';
let savedConvBaselineHash = '';

function convBaselinePath(): string | null {
  try {
    const dir = app.getPath('userData');
    return typeof dir === 'string' && dir.length > 0 ? join(dir, CONV_BASELINE_FILE) : null;
  } catch {
    return null;
  }
}

/** 宿主启动时异步恢复上次发给远端的 conversations 基线，重启后改少量会话也可直接走 diffJson 增量 */
async function loadPersistedConvBaseline(): Promise<void> {
  const file = convBaselinePath();
  if (!file) return;
  try {
    const raw = await readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as { h?: unknown; data?: unknown } | null;
    if (
      !parsed ||
      typeof parsed.h !== 'string' ||
      !parsed.data ||
      typeof parsed.data !== 'object'
    ) {
      return;
    }
    const json = JSON.stringify(parsed.data);
    if (readHash(json) !== parsed.h) return;
    readCache.seed(parsed.h, parsed.data, json.length);
    savedConvBaselineHash = parsed.h;
  } catch {}
}

function persistConvBaseline(h: string, json: string): void {
  if (!h || h === savedConvBaselineHash) return;
  const file = convBaselinePath();
  if (!file) return;
  savedConvBaselineHash = h;
  const payload = `{"h":${JSON.stringify(h)},"data":${json}}`;
  void writeFile(file, payload, 'utf8').catch(() => {
    if (savedConvBaselineHash === h) savedConvBaselineHash = '';
  });
}

/** 按数据源 revision 复用已编码/序列化/哈希的大读包，跳过重复 JSON.stringify 与 sha1 */
const prehashedReads = new Map<
  string,
  { rev: string; data: unknown; json: string; h: string; chars: number }
>();

function extractConversationsSeq(
  channel: string,
  rawResult: unknown
): { body: unknown; seq?: number } {
  if (
    channel !== IPC_CHANNELS.CONVERSATIONS_READ ||
    !rawResult ||
    typeof rawResult !== 'object' ||
    Array.isArray(rawResult)
  ) {
    return { body: rawResult };
  }
  const record = rawResult as Record<string, unknown>;
  if (typeof record.seq !== 'number') return { body: rawResult };
  const { seq, ...rest } = record;
  return { body: rest, seq };
}

function extractSettingsRev(
  channel: string,
  rawResult: unknown
): { body: unknown; settingsRev?: number } {
  if (
    channel !== IPC_CHANNELS.SETTINGS_READ ||
    !rawResult ||
    typeof rawResult !== 'object' ||
    Array.isArray(rawResult)
  ) {
    return { body: rawResult };
  }
  const record = rawResult as Record<string, unknown>;
  if (typeof record[SETTINGS_REV_FIELD] !== 'number') return { body: rawResult };
  const { [SETTINGS_REV_FIELD]: settingsRev, ...rest } = record;
  return { body: rest, settingsRev: settingsRev as number };
}

function encodePrehashedRead(
  channel: string,
  rawResult: unknown
): {
  data: unknown;
  json: string;
  h: string;
  chars: number;
  seq?: number;
  settingsRev?: number;
} | null {
  let rev: string | null = null;
  let body = rawResult;
  let seq: number | undefined;
  let settingsRev: number | undefined;
  if (channel === IPC_CHANNELS.SETTINGS_READ) {
    const extracted = extractSettingsRev(channel, rawResult);
    body = extracted.body;
    settingsRev = extracted.settingsRev;
    rev = String(settingsRevision());
  } else if (channel === IPC_CHANNELS.CONVERSATIONS_READ) {
    const extracted = extractConversationsSeq(channel, rawResult);
    body = extracted.body;
    seq = extracted.seq;
    rev = String(settingsRevision());
  } else if (channel === IPC_CHANNELS.SOURCE_AUTHORITY_READ) {
    const registry = getSourceAuthorityRegistry();
    rev = registry ? String(registry.revision) : null;
  }
  if (rev === null) return null;
  const cached = prehashedReads.get(channel);
  const meta = {
    ...(seq === undefined ? {} : { seq }),
    ...(settingsRev === undefined ? {} : { settingsRev }),
  };
  if (cached?.rev === rev) {
    return seq === undefined && settingsRev === undefined ? cached : { ...cached, ...meta };
  }
  const data = encodeRemoteValue(prepareResult(channel, body));
  const json = JSON.stringify(data ?? null);
  const entry = { rev, data, json, h: readHash(json), chars: json.length };
  prehashedReads.set(channel, entry);
  return seq === undefined && settingsRev === undefined ? entry : { ...entry, ...meta };
}

const rendererRoot = (): string => join(app.getAppPath(), 'out', 'renderer');

/** 必须早于 registerIpcHandlers：之后注册的 handler 才会进镜像表 */
export function setupRemoteRenderer(): void {
  invokeIdempotency = persistentIdempotency();
  installIpcRegistry(ipcMain as never);
  void loadPersistedConvBaseline();
  setRemoteHostHooks({
    command: handleRemoteCommand,
    linkDown: remoteLinkDown,
    linkRevoked: remoteLinkRevoked,
  });
  ipcMain.handle(IPC_CHANNELS.REMOTE_UPLOAD, async (event, name: unknown, data: unknown) => {
    if (!remoteSenderById(event.sender.id)) return { ok: false, error: 'not-remote' };
    if (typeof name !== 'string' || !(data instanceof Uint8Array)) {
      return { ok: false, error: 'invalid' };
    }
    if (data.byteLength > MAX_UPLOAD_BYTES) return { ok: false, error: 'too-large' };
    const safe =
      basename(name)
        .replace(/[\\/:*?"<>|\0]/g, '_')
        .slice(0, 200) || 'upload';
    const dir = join(app.getPath('temp'), 'enso-remote-uploads', randomUUID());
    await mkdir(dir, { recursive: true });
    const path = join(dir, safe);
    await writeFile(path, data);
    return { ok: true, path };
  });
}

const isMainWindowAlive = (): boolean => localMainContents() !== null;
/** 服务器没有本地界面，等同永久托盘态 */
const isTrayMode = (): boolean => localUi()?.trayMode() ?? true;

export const hasMainRenderer = (): boolean => isMainWindowAlive() || hasRemoteMain();

function isLeader(sender: RemoteSender): boolean {
  return remoteLeaderId(isMainWindowAlive()) === sender.id;
}

/** 主窗口开关、远端主界面接入/离开后调用：推送 leader 变化，并在托盘态把 pair 职责交给远端 leader */
export function refreshRemoteLeadership(): void {
  const desktop = isMainWindowAlive();
  const leader = remoteLeaderId(desktop);
  for (const sender of remoteSenders()) {
    if (sender.kind !== 'main') continue;
    const value = sender.id === leader;
    if (leaderSent.get(sender.id) === value) continue;
    leaderSent.set(sender.id, value);
    sender.send(IPC_CHANNELS.REMOTE_LEADER_CHANGED, value);
  }
  if (!desktop && isTrayMode()) {
    const headless = leader === null;
    if (isPairHeadless() !== headless) setPairHeadless(headless);
  }
  // 主界面有进出：接手的队列泵就位后再放行离开的页面留下的编辑态。退出途中不放，重启后读回时会清
  if (!isAppQuitting()) releaseOrphanedHolds();
}

function fakeEvent(sender: RemoteSender): IpcInvokeEvent & IpcEvent {
  return {
    sender,
    senderFrame: null,
    processId: -1,
    frameId: -1,
    ports: [],
    returnValue: undefined,
    defaultPrevented: false,
    preventDefault() {},
    reply: (channel: string, ...args: unknown[]) => sender.send(channel, ...args),
  } as unknown as IpcInvokeEvent & IpcEvent;
}

function settingsState(): Record<string, unknown> {
  const store = readSettings()?.['enso-settings'] as
    | { state?: Record<string, unknown> }
    | undefined;
  return store?.state ?? {};
}

function resolveProviderSecret(config: unknown): unknown {
  const providers = settingsState().providers;
  return resolveProviderProbeSecret(config, Array.isArray(providers) ? providers : []);
}

function prepareArgs(channel: string, args: unknown[]): unknown[] {
  switch (channel) {
    case IPC_CHANNELS.SETTINGS_WRITE_KEY: {
      const [name, value] = args;
      if (typeof name !== 'string') return args;
      // enso-settings 的密钥回填延迟到 settingsSync.mergeSettingsWrite，
      // 以便先相对 sender 基线求真差量，避免宿主密钥轮换或删除 provider 触发误合并
      if (name === SETTINGS_KEY) return args;
      return [name, restoreSecrets(value, readSettings()?.[name]), ...args.slice(2)];
    }
    case IPC_CHANNELS.SETTINGS_WRITE:
      return [restoreSecrets(args[0], readSettings()), ...args.slice(1)];
    case IPC_CHANNELS.PROVIDERS_LIST_MODELS:
    case IPC_CHANNELS.PROVIDERS_TEST:
      return [resolveProviderSecret(args[0]), ...args.slice(1)];
    default:
      return args;
  }
}

function prepareResult(channel: string, result: unknown, args: unknown[] = []): unknown {
  if (channel === IPC_CHANNELS.SETTINGS_READ) {
    return redactSecrets(withoutConversations(result));
  }
  if (
    channel === IPC_CHANNELS.CONVERSATIONS_READ ||
    channel === IPC_CHANNELS.SOURCE_AUTHORITY_READ
  ) {
    return compactRemoteWireResult(channel, result);
  }
  if (channel === IPC_CHANNELS.SECRETARY_GET_STATE) {
    const opts = args[1];
    const includeAllProposals =
      typeof opts === 'object' &&
      opts !== null &&
      (opts as { includeAllProposals?: unknown }).includeAllProposals === true;
    return trimSecretaryResult(channel, result, Date.now(), { includeAllProposals });
  }
  return trimSecretaryResult(channel, result);
}

const deliverer = (link: RemoteLink) =>
  Object.assign((frame: HostToRemote) => link.send(frame), {
    canBatch: () => link.v2 === true,
  });

function cancelGrace(sender: RemoteSender): void {
  const timer = graceTimers.get(sender.id);
  if (timer) clearTimeout(timer);
  graceTimers.delete(sender.id);
}

const REMOTE_READ_CACHE_IDLE_CLEAR_MS = 60_000;
let readCacheIdleTimer: NodeJS.Timeout | undefined;

/**
 * 远端全部离开一段时间后才回收只读缓存：同一 hello 里先 dispose 旧 sender 再建新的、
 * 手机切后台秒回都不能把增量基线清掉。清完从磁盘补回会话表基线，下次冷启动仍走增量。
 */
function clearRemoteReadCachesIfIdle(): void {
  if (readCacheIdleTimer || remoteSenders().length > 0) return;
  readCacheIdleTimer = setTimeout(() => {
    readCacheIdleTimer = undefined;
    if (remoteSenders().length > 0) return;
    prehashedReads.clear();
    readCache.clear();
    void loadPersistedConvBaseline();
  }, REMOTE_READ_CACHE_IDLE_CLEAR_MS);
  readCacheIdleTimer.unref?.();
}

function dispose(sender: RemoteSender): void {
  cancelGrace(sender);
  leaderSent.delete(sender.id);
  sender.destroy();
  clearRemoteReadCachesIfIdle();
}

function formatReadReply(
  sender: RemoteSender,
  channel: string,
  args: unknown[],
  rawResult: unknown,
  ifNone: string | undefined
): unknown {
  const expandedSeed = (encoded: unknown) =>
    writeSeedOf(channel, expandRemoteWireResult(channel, encoded))?.value;
  const prehashed = encodePrehashedRead(channel, rawResult);
  if (prehashed) {
    const seed = writeSeedOf(channel, prehashed.data);
    if (seed) {
      sender.writes.seedLazy(seed.name, () => expandedSeed(JSON.parse(prehashed.json)));
    }
    if (ifNone === undefined) {
      if (
        (prehashed.seq !== undefined || prehashed.settingsRev !== undefined) &&
        prehashed.data &&
        typeof prehashed.data === 'object' &&
        !Array.isArray(prehashed.data)
      ) {
        return {
          ...(prehashed.data as Record<string, unknown>),
          ...(prehashed.seq === undefined ? {} : { seq: prehashed.seq }),
          ...(prehashed.settingsRev === undefined
            ? {}
            : { [SETTINGS_REV_FIELD]: prehashed.settingsRev }),
        };
      }
      return prehashed.data;
    }
    const cachedReply = readCache.respondPrehashed(
      prehashed.data,
      prehashed.h,
      prehashed.chars,
      ifNone
    );
    if (channel === IPC_CHANNELS.CONVERSATIONS_READ) {
      persistConvBaseline(prehashed.h, prehashed.json);
    }
    if (prehashed.seq !== undefined || prehashed.settingsRev !== undefined) {
      return {
        __ensoCached: {
          ...cachedReply.__ensoCached,
          ...(prehashed.seq === undefined ? {} : { seq: prehashed.seq }),
          ...(prehashed.settingsRev === undefined ? {} : { settingsRev: prehashed.settingsRev }),
        },
      };
    }
    return cachedReply;
  }
  const data = encodeRemoteValue(prepareResult(channel, rawResult, args));
  const seed = writeSeedOf(channel, data);
  if (seed) {
    const value = expandedSeed(data);
    if (value !== undefined) sender.writes.seed(seed.name, value);
  }
  return ifNone === undefined ? data : readCache.respond(data, ifNone);
}

/** 首屏当前会话尾部可读直接依赖的优先通道：独立先发，不等全量会话表与后台缓存 */
const PREFETCH_CORE_CHANNELS: ReadonlySet<string> = new Set([
  IPC_CHANNELS.SETTINGS_READ,
  IPC_CHANNELS.SOURCE_AUTHORITY_READ,
  IPC_CHANNELS.AGENT_PARENT_HISTORY_TAIL,
]);
/** 超过此体积的单个预取结果拆成独立帧后发，避免兆级全量包队头阻塞小包与 same 响应 */
const PREFETCH_LARGE_ITEM_CHARS = 32 * 1024;

function splitPrefetchChunks(items: RemotePrefetchResultItem[]): RemotePrefetchResultItem[][] {
  const small: RemotePrefetchResultItem[] = [];
  const large: RemotePrefetchResultItem[] = [];
  for (const item of items) {
    const size = JSON.stringify(item.data ?? null).length;
    if (size >= PREFETCH_LARGE_ITEM_CHARS) large.push(item);
    else small.push(item);
  }
  const chunks: RemotePrefetchResultItem[][] = [];
  if (small.length > 0) chunks.push(small);
  for (const item of large) chunks.push([item]);
  return chunks;
}

async function runPrefetch(
  link: RemoteLink,
  sender: RemoteSender,
  requests: readonly RemotePrefetchItem[]
): Promise<void> {
  const seen = new Set<string>();
  const leader = isLeader(sender);
  const event = fakeEvent(sender);
  const coreTasks: Promise<RemotePrefetchResultItem | null>[] = [];
  const restTasks: Promise<RemotePrefetchResultItem | null>[] = [];
  for (const item of requests) {
    const dedupeKey = `${item.ch}\0${JSON.stringify(item.args)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    if (!PREFETCH_READ_CHANNELS.has(item.ch)) continue;
    if (!isRemoteChannelAllowed(item.ch, leader)) continue;
    const handler = registeredHandler(item.ch);
    if (!handler) continue;
    const task = (async () => {
      try {
        const decoded = decodeRemoteValue<unknown>(item.args);
        const args = prepareArgs(item.ch, Array.isArray(decoded) ? decoded : []);
        const rawResult = await handler(event, ...args);
        const data = formatReadReply(sender, item.ch, args, rawResult, item.h);
        return { ch: item.ch, args: item.args, data };
      } catch {
        return null;
      }
    })();
    if (PREFETCH_CORE_CHANNELS.has(item.ch)) coreTasks.push(task);
    else restTasks.push(task);
  }
  const emitBatch = async (
    batch: Promise<RemotePrefetchResultItem | null>[],
    hasMoreBatches: boolean
  ): Promise<void> => {
    const settled = await Promise.all(batch);
    if (!sender.online || sender.isDestroyed()) return;
    const items = settled.filter((entry): entry is RemotePrefetchResultItem => entry !== null);
    const chunks = splitPrefetchChunks(items);
    if (chunks.length === 0) {
      link.send({
        type: 'rpc-prefetch',
        cid: sender.cid,
        items: [],
        ...(hasMoreBatches ? { more: true as const } : {}),
      });
      return;
    }
    for (let i = 0; i < chunks.length; i += 1) {
      if (!sender.online || sender.isDestroyed()) return;
      const more = hasMoreBatches || i < chunks.length - 1;
      link.send({
        type: 'rpc-prefetch',
        cid: sender.cid,
        items: chunks[i],
        ...(more ? { more: true as const } : {}),
      });
    }
  };
  if (coreTasks.length > 0 && restTasks.length > 0) {
    await emitBatch(coreTasks, true);
    await emitBatch(restTasks, false);
    return;
  }
  await emitBatch(coreTasks.length > 0 ? coreTasks : restTasks, false);
}

async function hello(link: RemoteLink, command: Extract<RemoteToHost, { type: 'rpc-hello' }>) {
  const version = await rendererBuildId(rendererRoot(), app.getVersion());
  if (!version) {
    link.send({ type: 'rpc-ready', cid: command.cid, ok: false, error: 'renderer-missing' });
    return;
  }
  const ready = (sender: RemoteSender, resumed: boolean, prefetch = false): void => {
    const leader = sender.kind === 'main' && isLeader(sender);
    // 续连先回 rpc-ready 再补发断线期间积压的旧帧（含挂起时写入的 leader=false）：
    // 仅冷接入在此初始化 leaderSent；续连保留上次有序事件值，由随后的 refreshRemoteLeadership
    // 在补发帧之后追加权威的 REMOTE_LEADER_CHANGED，避免旧帧把续连回来的 leader 覆写成 false。
    if (sender.kind === 'main' && !resumed) leaderSent.set(sender.id, leader);
    link.send({
      type: 'rpc-ready',
      cid: command.cid,
      ok: true,
      resumed,
      version,
      platform: process.platform,
      leader,
      replay: true,
      ...(prefetch ? { prefetch: true as const } : {}),
    });
    // 仅断线续连后补发秘书重读通知：丢失过推送的远端借此自愈；冷启动浏览器随即自己拉列表与状态
    if (resumed) primeSecretaryRereads(sender, secretaryIdProvider());
  };
  const existing = getRemoteSender(link.pairId, command.cid);
  if (existing && existing.kind === command.kind) {
    cancelGrace(existing);
    existing.page = command.page;
    for (const stale of staleRemoteSenders(link.pairId, command.page)) dispose(stale);
    // 先回 ready 再补发：保留窗口可达几 MB，ready 排在后面时慢链路上浏览器久等不到，
    // 反复 hello 让宿主一遍遍重放，最终塞满中继的单连接队列被拆链
    if (existing.resume(deliverer(link), command.seq, () => ready(existing, true))) {
      refreshRemoteLeadership();
      return;
    }
  }
  if (existing) dispose(existing);
  const sender = new RemoteSender(link.pairId, command.cid, command.kind, deliverer(link));
  addRemoteSender(sender);
  sender.page = command.page;
  for (const stale of staleRemoteSenders(link.pairId, command.page)) dispose(stale);
  const prefetch = Array.isArray(command.prefetch) && command.prefetch.length > 0;
  ready(sender, false, prefetch);
  refreshRemoteLeadership();
  if (prefetch && command.prefetch) void runPrefetch(link, sender, command.prefetch);
}

async function invoke(link: RemoteLink, command: Extract<RemoteToHost, { type: 'rpc-invoke' }>) {
  const sender = getRemoteSender(link.pairId, command.cid);
  if (!sender) {
    link.send({
      type: 'rpc-result',
      cid: command.cid,
      id: command.id,
      ok: false,
      error: 'remote-session-lost',
    });
    return;
  }
  // sender 仍在宽限期挂起中：等浏览器紧随其后的 rpc-hello 续连并重发，不提前拒掉导致误判空历史
  if (!sender.online) return;
  // 浏览器续上后会重发未决 invoke：已处理过的不再执行，结果由 seq 补发送达
  if (!sender.accept(command.id)) return;
  const fail = (error: string) =>
    sender.post({ type: 'rpc-result', cid: command.cid, id: command.id, ok: false, error });
  if (!isRemoteChannelAllowed(command.ch, isLeader(sender))) {
    return fail(`Channel '${command.ch}' is not available remotely`);
  }
  const handler = registeredHandler(command.ch);
  if (!handler) return fail(`No handler registered for '${command.ch}'`);
  const decoded = decodeRemoteValue<unknown>(command.args);
  const marks = takeRemoteMarks(Array.isArray(decoded) ? decoded : []);
  if (marks.upsertReset) sender.resetUpserts();
  let raw = marks.args;
  let commit: (() => void) | undefined;
  if (command.ch === IPC_CHANNELS.SETTINGS_WRITE_KEY && typeof raw[0] === 'string') {
    try {
      const resolved = sender.writes.resolve(raw[0], raw[1]);
      raw = [raw[0], resolved.value, ...raw.slice(2)];
      commit = resolved.commit;
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  }
  const args = prepareArgs(command.ch, raw);
  const runHandler = async (): Promise<unknown> => {
    const rawResult = await handler(fakeEvent(sender), ...args);
    commit?.();
    return rawResult;
  };
  try {
    const rawResult =
      command.clientMsgId && DEDUPED_CHANNELS.has(command.ch)
        ? (await invokeIdempotency.execute(link.pairId, command.clientMsgId, runHandler)).data
        : await runHandler();
    sender.post({
      type: 'rpc-result',
      cid: command.cid,
      id: command.id,
      ok: true,
      data: formatReadReply(sender, command.ch, args, rawResult, marks.ifNone),
    });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

function emit(link: RemoteLink, command: Extract<RemoteToHost, { type: 'rpc-send' }>): void {
  const sender = getRemoteSender(link.pairId, command.cid);
  if (!sender?.online || !sender.accept(command.id)) return;
  if (!isRemoteChannelAllowed(command.ch, isLeader(sender))) return;
  const decoded = decodeRemoteValue<unknown>(command.args);
  const args = Array.isArray(decoded) ? decoded : [];
  const event = fakeEvent(sender);
  for (const listener of registeredListeners(command.ch)) {
    try {
      listener(event, ...args);
    } catch (error) {
      console.warn(`[remote] listener ${command.ch} failed`, error);
    }
  }
}

async function asset(link: RemoteLink, command: Extract<RemoteToHost, { type: 'asset-get' }>) {
  const reply = (status: number, mime: string, body: Uint8Array) =>
    link.v2
      ? link.send({ type: 'asset', id: command.id, status, mime, bin: body })
      : link.send({ type: 'asset', id: command.id, status, mime, data: encodeBase64(body) });
  if (command.path === 'meta') {
    const root = rendererRoot();
    const version = await rendererBuildId(root, app.getVersion());
    const download = version
      ? await downloadEstimate(root, link.gzip === true, version, link.v2 === true)
      : 0;
    const bundle = version ? (await bundleManifest(root, version))?.id : undefined;
    const body = JSON.stringify(
      version
        ? {
            version,
            platform: process.platform,
            ...(download ? { download } : {}),
            ...(bundle ? { bundle } : {}),
          }
        : {}
    );
    reply(version ? 200 : 503, 'application/json', new TextEncoder().encode(body));
    return;
  }
  if (command.path.startsWith('r/')) {
    const file = await readRendererAsset(rendererRoot(), command.path.slice(2));
    reply(file.status, file.mime, file.body);
    return;
  }
  if (command.path.startsWith('li/')) {
    let url: string;
    try {
      url = decodeURIComponent(command.path.slice(3));
    } catch {
      reply(400, 'text/plain', new Uint8Array());
      return;
    }
    const response = await handleLocalImageRequest(url, null);
    const body = new Uint8Array(await response.arrayBuffer());
    if (body.byteLength > MAX_LOCAL_IMAGE_BYTES) {
      reply(413, 'text/plain', new Uint8Array());
      return;
    }
    const rawMime = response.headers.get('content-type') ?? 'application/octet-stream';
    const out =
      response.status === 200
        ? shrinkRemoteAvatar(url, rawMime, body, images)
        : { contentType: rawMime, body };
    reply(response.status, out.contentType, out.body);
    return;
  }
  reply(404, 'text/plain', new Uint8Array());
}

export async function handleRemoteCommand(link: RemoteLink, command: RemoteToHost): Promise<void> {
  switch (command.type) {
    case 'rpc-hello':
      await hello(link, command);
      return;
    case 'rpc-bye': {
      const sender = getRemoteSender(link.pairId, command.cid);
      if (sender) dispose(sender);
      refreshRemoteLeadership();
      return;
    }
    case 'rpc-invoke':
      // 不阻塞接收队列：长耗时 handler（spawn、搜索）不应卡住同连接的后续帧
      void invoke(link, command);
      return;
    case 'rpc-send':
      emit(link, command);
      return;
    case 'asset-get':
      void asset(link, command).catch(() =>
        link.send({ type: 'asset', id: command.id, status: 500, mime: 'text/plain', data: '' })
      );
      return;
  }
}

/** 配对连接断开：该设备的远端 renderer 进入宽限期，超时销毁 */
export function remoteLinkDown(pairId: string): void {
  for (const sender of remoteSenders(pairId)) {
    if (!sender.online) continue;
    sender.suspend();
    cancelGrace(sender);
    scheduleGrace(sender, Date.now());
  }
  // 挂起的页面收不到事件，立刻把 leader 让给还在线的页面
  refreshRemoteLeadership();
}

/** 缓冲没溢出就留着续；溢出或挂起太久才销毁。到点再看，期间回来即取消 */
function scheduleGrace(sender: RemoteSender, suspendedAt: number): void {
  const elapsed = Date.now() - suspendedAt;
  const action = resumeGrace({
    retainedBytes: sender.bufferedBytes,
    maxBytes: sender.bufferLimit,
    suspendedMs: elapsed,
  });
  if (action === 'dispose') {
    graceTimers.delete(sender.id);
    dispose(sender);
    refreshRemoteLeadership();
    return;
  }
  graceTimers.set(
    sender.id,
    setTimeout(() => scheduleGrace(sender, suspendedAt), 5_000)
  );
}

/** 设备被解绑：立即销毁 */
export function remoteLinkRevoked(pairId: string): void {
  invokeIdempotency.clearPair(pairId);
  const senders = remoteSenders(pairId);
  for (const sender of senders) dispose(sender);
  if (senders.length > 0) refreshRemoteLeadership();
}
