import {
  applyConversationsPatch,
  type ConversationsPatch,
  diffConversations,
  isConversationsStore,
  isEmptyConversationsPatch,
  removesAllConversations,
  type SequencedConversationsPatch,
} from '@shared/conversationsPatch';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { localMainContents } from '../renderers';
import { remoteSenders } from './senders';

export const CONVERSATIONS_KEY = 'enso-conversations';

/** 远端整份设置不带会话表：它单独经 conversations:read 取（有缓存和增量），这里重复带要多下载近 1MB */
export function withoutConversations<T>(settings: T): T {
  if (!settings || typeof settings !== 'object' || !(CONVERSATIONS_KEY in settings))
    return settings;
  const { [CONVERSATIONS_KEY]: _omit, ...rest } = settings as Record<string, unknown>;
  return rest as T;
}

/**
 * 每个主界面一本账：它最近一次写回的值（或 conversations:read 时的磁盘值），
 * 以及已推给它、它还没确认应用的补丁。写回时先回放已确认的补丁再求差量，
 * 否则用旧值写回会把 Main 期间插入的行抹掉。
 */
interface PeerLedger {
  base: unknown;
  pending: { seq: number; patch: ConversationsPatch }[];
  /** 未确认补丁溢出后丢了账：重读（conversations:read）之前它的写回一律拒收 */
  overflowed?: true;
}

const ledgers = new Map<number, PeerLedger>();
const watched = new WeakSet<object>();
const mergedListeners = new Set<(patch: ConversationsPatch) => void>();
/**
 * 补丁序号从本次启动的毫秒时刻 ×1000 起算：重启后的序号总比旧周期发出的大，
 * 远端拿着旧周期的高确认号也不会把新补丁当成已应用丢掉。
 * 低于起点的确认号来自旧周期（或乐观水合时被清零），这种写回不能信。
 */
const BOOT_SEQ = Date.now() * 1000;
let patchSeq = BOOT_SEQ;

/** 当前补丁序号：读回时交给 renderer 作为确认号起点 */
export const conversationsPatchSeq = (): number => patchSeq;

interface Peer {
  id: number;
  send(patch: SequencedConversationsPatch): void;
  resync(): void;
}

const MAX_PENDING_PATCHES = 200;

function mainPeers(): Peer[] {
  const peers: Peer[] = [];
  const contents = localMainContents();
  if (contents) {
    peers.push({
      id: contents.id,
      send: (patch) => contents.send(IPC_CHANNELS.CONVERSATIONS_PATCH, patch),
      resync: () => contents.send(IPC_CHANNELS.CONVERSATIONS_RESYNC),
    });
  }
  for (const sender of remoteSenders()) {
    if (sender.kind !== 'main') continue;
    peers.push({
      id: sender.id,
      send: (patch) => sender.send(IPC_CHANNELS.CONVERSATIONS_PATCH, patch),
      resync: () => sender.send(IPC_CHANNELS.CONVERSATIONS_RESYNC),
    });
  }
  return peers;
}

type SenderLike = {
  id: number;
  once?: (event: 'destroyed', listener: () => void) => unknown;
  on?(event: string, listener: () => void): unknown;
  send?: (channel: string, ...args: unknown[]) => void;
};

function track(sender: SenderLike): void {
  if (watched.has(sender) || typeof sender.once !== 'function') return;
  watched.add(sender);
  sender.once('destroyed', () => ledgers.delete(sender.id));
  // 刷新后 webContents 还是同一个，但刷新前的编辑框已经没了
  sender.on?.('did-navigate', () => {
    for (const [key, holder] of holders) if (holder === sender.id) holders.delete(key);
  });
}

/** 排队消息的 held 由哪个主界面标上：页面不在了，这条就没人放行 */
const holders = new Map<string, number>();
const holderKey = (conversationId: string, messageId: string): string =>
  `${conversationId}\0${messageId}`;

const heldIds = (row: unknown): string[] => {
  const queued = recordOf(row)?.queuedMessages;
  if (!Array.isArray(queued)) return [];
  return queued.flatMap((item) => {
    const message = recordOf(item);
    return message?.held === true && typeof message.id === 'string' ? [message.id] : [];
  });
};

function noteHolders(sender: SenderLike, current: unknown, patch: ConversationsPatch): void {
  const disk = rowsOf(current);
  for (const [id, row] of Object.entries(patch.upserts)) {
    if (!Object.hasOwn(row.set, 'queuedMessages') && !row.unset.includes('queuedMessages')) {
      continue;
    }
    const before = new Set(heldIds(disk[id]));
    for (const messageId of heldIds(row.set)) {
      if (!before.delete(messageId)) holders.set(holderKey(id, messageId), sender.id);
    }
    for (const messageId of before) holders.delete(holderKey(id, messageId));
  }
}

/** 会话行里已没有活着的主界面在编辑、却还标着 held 的排队消息 id */
export function orphanedHolds(conversationId: string, row: unknown): string[] {
  const ids = heldIds(row);
  if (ids.length === 0) return ids;
  const alive = new Set(mainPeers().map((peer) => peer.id));
  return ids.filter((id) => !alive.has(holders.get(holderKey(conversationId, id)) ?? -1));
}

/** 只在该 sender 还没有账本时建账：settings store 的重读频繁，不能重置会话账本 */
export function noteConversationsRead(sender: SenderLike, value: unknown): void {
  if (ledgers.has(sender.id)) return;
  track(sender);
  ledgers.set(sender.id, { base: value, pending: [] });
}

/** 主界面显式读会话：返回磁盘值与当前序号，并把账本重置为这份值 */
export function readConversationsFor(
  sender: SenderLike,
  current: unknown
): { value: unknown; seq: number } {
  track(sender);
  ledgers.set(sender.id, { base: current, pending: [] });
  return { value: current, seq: patchSeq };
}

/** 没有账本的 peer 不记 pending：它的写回以磁盘值为基线，本身就是正确的 */
function pushTo(peer: Peer, patch: ConversationsPatch): void {
  const seq = ++patchSeq;
  const ledger = ledgers.get(peer.id);
  if (ledger) {
    if (ledger.overflowed) return;
    if (ledger.pending.length >= MAX_PENDING_PATCHES) {
      // 只丢补丁内存、不删账：删了账它的旧写回会以磁盘为基线，把没送达的补丁当成本端删除
      ledgers.set(peer.id, { base: undefined, pending: [], overflowed: true });
      peer.resync();
      return;
    }
    ledger.pending.push({ seq, patch });
  }
  peer.send({ ...patch, seq });
}

function notifyMerged(patch: ConversationsPatch): void {
  for (const listener of mergedListeners) listener(patch);
}

/** 拒收写回：磁盘与账本都不动，让写回方按 conversations:read 重新水合，免得带着坏内存再写 */
function rejectWrite(sender: SenderLike, current: unknown, reason: string): unknown {
  console.warn(`[conversations] 拒绝${reason}写入`);
  sender.send?.(IPC_CHANNELS.CONVERSATIONS_RESYNC);
  return current;
}

type Row = Record<string, unknown>;
const recordOf = (value: unknown): Row | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Row) : undefined;
const rowsOf = (value: unknown): Record<string, unknown> =>
  recordOf(recordOf(recordOf(value)?.state)?.conversations) ?? {};

/**
 * driver:'main' 行的 goal 只认 Main 写：界面改目标走 goalAction，写回里出现的 goal 差量只会是旧内存。
 * 返回去掉这些差量的补丁，以及需要推回写回方、让它内存对齐磁盘的纠正补丁。
 */
function withoutMainOwnedGoal(
  current: unknown,
  patch: ConversationsPatch
): { patch: ConversationsPatch; dropped: string[]; correction: ConversationsPatch } {
  const disk = rowsOf(current);
  const upserts: ConversationsPatch['upserts'] = {};
  const correction: ConversationsPatch = { upserts: {}, removes: [] };
  const dropped: string[] = [];
  for (const [id, row] of Object.entries(patch.upserts)) {
    const diskRow = recordOf(disk[id]);
    const mainDriven = (diskRow ?? row.set).driver === 'main';
    if (!mainDriven || !(Object.hasOwn(row.set, 'goal') || row.unset.includes('goal'))) {
      upserts[id] = row;
      continue;
    }
    dropped.push(id);
    const { goal: _goal, ...set } = row.set;
    const unset = row.unset.filter((key) => key !== 'goal');
    if (!diskRow || Object.keys(set).length > 0 || unset.length > 0) upserts[id] = { set, unset };
    if (!diskRow) continue;
    correction.upserts[id] =
      diskRow.goal === undefined
        ? { set: {}, unset: ['goal'] }
        : { set: { goal: diskRow.goal }, unset: [] };
  }
  return { patch: { ...patch, upserts }, dropped, correction };
}

const queuedCount = (row: unknown): number => {
  const queued = recordOf(row)?.queuedMessages;
  return Array.isArray(queued) ? queued.length : 0;
};

/** 诊断：写回改了派出会话的排队条数（旧缓存回写排队消息会在这里留痕） */
function logMainQueueWrites(
  sender: SenderLike,
  current: unknown,
  patch: ConversationsPatch,
  ackSeq: number
): void {
  const disk = rowsOf(current);
  for (const [id, row] of Object.entries(patch.upserts)) {
    if (recordOf(disk[id])?.driver !== 'main') continue;
    const touched =
      Object.hasOwn(row.set, 'queuedMessages') || row.unset.includes('queuedMessages');
    if (!touched) continue;
    const before = queuedCount(disk[id]);
    const after = queuedCount(row.set);
    if (before === after) continue;
    console.info(
      `[conversations] 写回改了派出会话的排队消息 sender=${sender.id} ack=${ackSeq} seq=${patchSeq} id=${id} ${before}→${after}`
    );
  }
}

/**
 * renderer 整份写回：回放已确认的补丁得到它写这份值时看到的磁盘状态，
 * 只把差量合并进磁盘，再以新序号推给其他主界面。
 * 差量会删光磁盘上现有的全部会话时拒收（用户明确删除走 Main 的删除入口，不经这里）。
 * 确认号不在本次启动周期内（旧周期、乐观水合清零、或超过已发出的最大序号）时拒收并要求整份重读：
 * 这时账本回放不出写回方看到的磁盘状态，差量会把旧内存当成本端改动。
 */
export function mergeConversationsWrite(
  sender: SenderLike,
  current: unknown,
  value: unknown,
  ackSeq = 0
): unknown {
  track(sender);
  if (value === undefined) {
    ledgers.set(sender.id, { base: undefined, pending: [] });
    return undefined;
  }
  if (!isConversationsStore(value)) return rejectWrite(sender, current, '结构不合法的');
  if (ackSeq < BOOT_SEQ || ackSeq > patchSeq) {
    console.info(
      `[conversations] 拒收确认号不在本次启动周期内的写回 sender=${sender.id} ack=${ackSeq} seq=${patchSeq} boot=${BOOT_SEQ}`
    );
    sender.send?.(IPC_CHANNELS.CONVERSATIONS_RESYNC);
    return current;
  }
  const ledger = ledgers.get(sender.id) ?? { base: current, pending: [] };
  if (ledger.overflowed) return rejectWrite(sender, current, '账本溢出后未重读的');
  let expected = ledger.base;
  const pending: { seq: number; patch: ConversationsPatch }[] = [];
  for (const entry of ledger.pending) {
    if (entry.seq <= ackSeq) expected = applyConversationsPatch(expected, entry.patch);
    else pending.push(entry);
  }
  const owned = withoutMainOwnedGoal(current, diffConversations(expected, value));
  const local = owned.patch;
  if (removesAllConversations(current, local)) return rejectWrite(sender, current, '整表删除');
  if (owned.dropped.length > 0) {
    console.info(
      `[conversations] 丢弃写回里派出会话的 goal 差量 sender=${sender.id} ack=${ackSeq} seq=${patchSeq} ids=${owned.dropped.join(',')}`
    );
  }
  logMainQueueWrites(sender, current, local, ackSeq);
  noteHolders(sender, current, local);
  ledgers.set(sender.id, { base: value, pending });
  const all = mainPeers();
  const peers = all.filter((peer) => peer.id !== sender.id);
  // 写回方内存里还留着被丢掉的 goal：推一份磁盘值回去，它的界面与下一次写回才和磁盘一致
  const self = all.find((peer) => peer.id === sender.id);
  if (self && !isEmptyConversationsPatch(owned.correction)) pushTo(self, owned.correction);
  const empty = isEmptyConversationsPatch(local);
  const merged = empty ? (current ?? value) : applyConversationsPatch(current, local);
  if (!empty) {
    for (const peer of peers) pushTo(peer, local);
    notifyMerged(local);
  }
  return peers.length === 0 ? withWriterFields(merged, value) : merged;
}

/**
 * 补丁只管会话行与 order。独占时 activeId、version 等其余字段仍以写回方为准（原整份覆盖语义）；
 * 多主界面时不让任何一端改磁盘上的 activeId。
 */
function withWriterFields(merged: unknown, value: unknown): unknown {
  const record = (v: unknown): Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const mergedState = record(record(merged).state);
  return {
    ...record(value),
    state: {
      ...record(record(value).state),
      conversations: mergedState.conversations,
      order: mergedState.order,
    },
  };
}

/** Main 侧写入入口：把补丁并进磁盘值并推给主界面（exceptId 是已有这份变化的发起方），返回应落盘的值 */
export function applyMainConversationsPatch(
  current: unknown,
  patch: ConversationsPatch,
  exceptId?: number
): unknown {
  if (isEmptyConversationsPatch(patch)) return current;
  for (const peer of mainPeers()) if (peer.id !== exceptId) pushTo(peer, patch);
  notifyMerged(patch);
  return applyConversationsPatch(current, patch);
}

/** 磁盘上的会话值被合并后通知（用户排队消息经写回抵达 Main 时补投） */
export function onConversationsMerged(listener: (patch: ConversationsPatch) => void): () => void {
  mergedListeners.add(listener);
  return () => mergedListeners.delete(listener);
}
