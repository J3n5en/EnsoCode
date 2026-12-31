/**
 * 记忆子系统的 Main 侧门面（Memory v2）。
 *
 * v2 彻底移除独立的 enso-memory-service utilityProcess、本地 Embedding 模型、sqlite-vec 与 KG 图谱：
 * 所有操作直接在 Main 进程以本地 Markdown 语义目录 + 内存 BM25F 倒排索引执行。
 * 同时保留原导出签名以兼容 main/index.ts、ipc/agent.ts、ipc/bots.ts 与 secretary/dispatchRecall.ts。
 */
import { rmSync } from 'node:fs';
import path from 'node:path';
import { app } from '@platform';
import type { ChildSessionIdentity, SessionIdentity } from '@shared/builtinAgents';
import type { MemoryEditPatch } from '@shared/memory/dto';
import type { ForgettingSettings } from '@shared/memory/forgetting';
import type { MemoryRecallHit } from '@shared/memory/recall';
import type { MemoryOp } from '@shared/types/agent';
import {
  type Complete,
  type DistillJob,
  type DistillPayload,
  normalizeMessageTimestamp,
  type TranscriptMessage,
  toLocalIsoTimestamp,
} from './memory/distill';
import type { MemorySpaceContext } from './memory/space';
import { MemoryV2Service } from './memoryV2/service';
import { shutdownSessionSearchIndexWorker } from './memoryV2/sessionSearchIndexWorkerClient';
import { memorySnapshotSidecarPath } from './memoryV2/snapshotSidecar';

export interface MemoryDistillConfig {
  enabled?: boolean;
  deepEnabled?: boolean;
  complete?: () => Promise<Complete | null>;
}

export interface MemoryKgConfig {
  enabled?: boolean;
}

export interface MemoryEmbeddingConfig {
  modelId?: string;
}

export interface ForgettingRunSummary {
  scanned: number;
  candidates: number;
  archived: number;
  skipped: number;
  durationMs: number;
}

export type ManualEditPatch = Partial<MemoryEditPatch>;
export interface ManualEditResult {
  semanticChanged: boolean;
  embedded: boolean;
}

let onMemoryChanged: (() => void) | null = null;
let llmResolver: (() => Promise<Complete | null>) | null = null;
let autoDreamEnabled = false;
let deepDreamEnabled = false;
let projectRootResolver: ((spaceId: string) => string | null) | null = null;
let sessionFilesResolver: ((sessionId: string) => readonly string[]) | null = null;
let idleDreamTimer: ReturnType<typeof setInterval> | null = null;
let searchPrewarmTimer: ReturnType<typeof setTimeout> | null = null;
let memoryHiddenSessionKeys: (() => ReadonlySet<string>) | undefined;
const EMPTY_SESSION_KEYS: ReadonlySet<string> = new Set();

/** 长会话既不结束也不压缩时，靠定时检查把已到门槛的待整理会话整理掉 */
export const IDLE_DREAM_CHECK_INTERVAL_MS = 30 * 60_000;

// 用定时器而非系统空闲检测：@platform 的 powerMonitor 只有 resume 事件，server 宿主也没有空闲时间
function syncIdleDreamTimer(): void {
  if (autoDreamEnabled && !idleDreamTimer) {
    idleDreamTimer = setInterval(() => {
      void getMemoryV2Service()
        .runIdleDreamTick()
        .catch((err) => console.warn('[memory-v2] idle dream failed:', err));
    }, IDLE_DREAM_CHECK_INTERVAL_MS);
    idleDreamTimer.unref?.();
  } else if (!autoDreamEnabled && idleDreamTimer) {
    clearInterval(idleDreamTimer);
    idleDreamTimer = null;
  }
}

export function setMemoryChangeListener(listener: (() => void) | null): void {
  onMemoryChanged = listener;
}

/** ipc/agent 注入整理 LLM 链（remoteComplete → completeText） */
export function setMemoryLlmResolver(resolver: (() => Promise<Complete | null>) | null): void {
  llmResolver = resolver;
}

/** ipc/agent 注入项目根目录解析器（供深度 Agentic Dream 只读代码核验沙箱使用） */
export function setMemoryProjectRootResolver(
  resolver: ((spaceId: string) => string | null) | null
): void {
  projectRootResolver = resolver;
}

/** Main 装配：会话 id -> 当前及旧代 jsonl 文件（供 user_stated quote 校验回溯本会话） */
export function setMemorySessionFilesResolver(
  resolver: ((sessionId: string) => readonly string[]) | null
): void {
  sessionFilesResolver = resolver;
}

/** Main 装配：记忆读侧排除隐身会话（id 与其 jsonl 路径）。未装配时返回空集合 */
export function setMemoryHiddenSessionKeysProvider(provider: () => ReadonlySet<string>): void {
  memoryHiddenSessionKeys = provider;
}

export function setMemoryServiceProgressSink(_sink: ((progress: unknown) => void) | null): void {
  // v2 零本地模型下载，保留空实现兼容既有调用点
}

function memoryRoot(): string {
  return path.join(app.getPath('userData'), 'memory');
}

function legacyGpuBackendsDir(): string {
  return path.join(app.getPath('userData'), 'llama-gpu-backends');
}

function sessionsRoot(): string {
  return path.join(app.getPath('userData'), 'agent', 'sessions');
}

/** 从会话条目及投影消息中提取源消息的 ISO 时间戳，换成用户当地时间（优先条目级权威 ISO 字符串，其次消息级时间戳） */
export function resolveTranscriptEntryTimestamp(
  entryTimestamp: unknown,
  projectedTimestamp?: unknown,
  rawTimestamp?: unknown
): string | undefined {
  const timestamp =
    normalizeMessageTimestamp(entryTimestamp) ??
    normalizeMessageTimestamp(projectedTimestamp) ??
    normalizeMessageTimestamp(rawTimestamp);
  return timestamp && toLocalIsoTimestamp(timestamp);
}

export function extractTranscriptMessagesFromBranch(
  branch: readonly { id?: string; timestamp?: unknown }[],
  toContextMessages: (entry: never) => readonly unknown[],
  project: (raw: unknown) => {
    role: string;
    content: unknown;
    timestamp?: unknown;
  } | null
): TranscriptMessage[] {
  const out: TranscriptMessage[] = [];
  for (const entry of branch) {
    const entryTs = entry.timestamp;
    for (const raw of toContextMessages(entry as never)) {
      const m = project(raw);
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
      const text = (m.content as { type: string; text?: string }[])
        .filter((p) => p.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text as string)
        .join('\n');
      if (text.trim()) {
        const timestamp = resolveTranscriptEntryTimestamp(
          entryTs,
          m.timestamp,
          raw && typeof raw === 'object' ? (raw as { timestamp?: unknown }).timestamp : undefined
        );
        out.push({
          role: m.role,
          text,
          entryId: entry.id,
          ...(timestamp ? { timestamp } : {}),
        });
      }
    }
  }
  return out;
}

async function readTranscriptMain(sessionFile: string): Promise<TranscriptMessage[]> {
  const [{ readSessionBranch }, { sessionEntryToContextMessages }, { projectMessage }] =
    await Promise.all([
      import('./sessionJsonlReader'),
      import('../../agent/sessionEntryMessages'),
      import('../../agent/projection'),
    ]);
  const root = path.resolve(sessionsRoot());
  const resolved = path.resolve(sessionFile);
  if (!resolved.startsWith(`${root}${path.sep}`)) return [];
  const branch = readSessionBranch(resolved);
  return extractTranscriptMessagesFromBranch(
    branch,
    sessionEntryToContextMessages as (entry: never) => readonly unknown[],
    projectMessage
  );
}

let serviceInstance: MemoryV2Service | null = null;

export function getMemoryV2Service(): MemoryV2Service {
  if (!serviceInstance) {
    serviceInstance = new MemoryV2Service({
      memoryRoot,
      legacyGpuBackendsDir,
      sessionsDir: sessionsRoot,
      llmResolver: async () => (await llmResolver?.()) ?? null,
      transcriptReader: readTranscriptMain,
      sessionFilesResolver: (sessionId) => sessionFilesResolver?.(sessionId) ?? [],
      onChanged: () => {
        try {
          onMemoryChanged?.();
        } catch {}
      },
      isAutoDreamEnabled: () => autoDreamEnabled,
      isDeepDreamEnabled: () => deepDreamEnabled,
      projectRootResolver: (spaceId) => projectRootResolver?.(spaceId) ?? null,
      memoryHiddenSessionKeys: () => memoryHiddenSessionKeys?.() ?? EMPTY_SESSION_KEYS,
    });
  }
  return serviceInstance;
}

/** 测试 / 诊断用：v2 无独立子进程 */
export function memoryServiceAlive(): boolean {
  return false;
}

export function memoryServiceActive(): boolean {
  return false;
}

export function isMissingDb(value: unknown): value is { missing: true } {
  return (
    Boolean(value) && typeof value === 'object' && (value as { missing?: unknown }).missing === true
  );
}

/** 兼容旧调用点；v2 所有 IPC 与服务均直接调 getMemoryV2Service() */
export async function memoryServiceOp<T>(_op: string, _args?: unknown): Promise<T> {
  return { missing: true } as T;
}

// ---- 核心运行时入口（全面走 Memory v2） ----

/** 删除一个记忆空间（Bot / 聊天 / 项目被删时调用），索引 + Markdown 目录一起清 */
export function removeMemoryV2Space(spaceId: string): { removed: boolean; docs: number } {
  return getMemoryV2Service().removeSpace(spaceId);
}

export function invokeMemory(
  op: MemoryOp,
  params: unknown,
  scope: MemorySpaceContext | string | null
): Promise<unknown> {
  return getMemoryV2Service().invokeTool(op, params, scope);
}

/** 会话启动热前缀（Frozen Snapshot L0/L1，耗时 < 2ms） */
export function getMemoryHotSnapshot(
  ctx: MemorySpaceContext,
  labeler?: (spaceId: string) => string
): string {
  try {
    return getMemoryV2Service().getHotSnapshot(ctx, labeler);
  } catch (error) {
    console.warn('[memory-v2] getHotSnapshot failed:', error);
    return '';
  }
}

/** 秘书派发注入的记忆检索：本地 BM25F 检索直返 */
export async function recallMemoriesForDispatch(opts: {
  query: string;
  spaceIds: string[];
  limit: number;
}): Promise<MemoryRecallHit[]> {
  try {
    return getMemoryV2Service().recallForDispatch(opts);
  } catch {
    return [];
  }
}

export function scheduleMemoryDistill(
  payload: DistillPayload,
  _options?: { continueFromLastJob?: boolean }
): Promise<string | undefined> {
  return getMemoryV2Service().scheduleSessionDream(payload);
}

export async function distillSessionNow(
  payload: DistillPayload,
  _options?: { force?: boolean }
): Promise<boolean> {
  await getMemoryV2Service().scheduleSessionDream(payload);
  const res = await getMemoryV2Service().runDreamNow();
  return res.ok;
}

// ---- 兼容旧签名（v2 已移除向量/KG/遗忘定时任务，保持无副作用降级） ----

export async function approvePendingMemoryWrite(
  _id: string
): Promise<{ ok: boolean; error?: string }> {
  return { ok: false, error: 'Not applicable in Memory v2.' };
}

export async function editMemory(
  id: string,
  patch: ManualEditPatch
): Promise<ManualEditResult | null> {
  const res = getMemoryV2Service().updateLegacy(id, {
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.content !== undefined ? { content: patch.content } : {}),
    ...(patch.unitType !== undefined ? { unitType: patch.unitType } : {}),
  });
  return res.ok ? ({ semanticChanged: true, embedded: true } as unknown as ManualEditResult) : null;
}

export async function getMemoryDistillJobs(_limit?: number): Promise<DistillJob[]> {
  return [];
}

export async function getMemoryKgJobs(_limit?: number): Promise<unknown[]> {
  return [];
}

export async function getMemoryKgFailedCount(): Promise<number> {
  return 0;
}

export async function retryFailedMemoryKg(): Promise<number> {
  return 0;
}

export async function getMemoryReembedProgress(): Promise<null> {
  return null;
}

export async function awaitMemoryDistill(): Promise<void> {}
export async function awaitSessionDistill(_sessionId: string): Promise<void> {}
export async function awaitMemoryKg(): Promise<void> {}
export async function awaitMemoryReconcile(): Promise<void> {}
export async function awaitMemoryReembed(): Promise<void> {}
export async function awaitMemoryEmbeddingClose(): Promise<void> {}
export async function flushMemoryDistillQueue(): Promise<void> {}

export async function runMemoryForgettingNow(): Promise<ForgettingRunSummary> {
  return {
    scanned: 0,
    candidates: 0,
    archived: 0,
    skipped: 0,
    durationMs: 0,
  };
}

export async function runMemoryReconcileNow(): Promise<null> {
  return null;
}

export async function getMemoryEmbeddingError(): Promise<string | null> {
  return null;
}

export async function refreshMemoryEmbedding(_opts?: { reembed?: boolean }): Promise<boolean> {
  return false;
}

export async function releaseMemoryChatSlot(): Promise<void> {}

export function closeMemoryDb(): void {
  if (idleDreamTimer) {
    clearInterval(idleDreamTimer);
    idleDreamTimer = null;
  }
  if (searchPrewarmTimer) {
    clearTimeout(searchPrewarmTimer);
    searchPrewarmTimer = null;
  }
  shutdownSessionSearchIndexWorker();
  serviceInstance?.close();
  serviceInstance = null;
}

/** 启动空闲后后台排队预建会话 FTS 索引；不阻塞启动，也不创建空库 */
export function scheduleMemoryServiceWarmup(delayMs = 3_000): void {
  if (searchPrewarmTimer) clearTimeout(searchPrewarmTimer);
  searchPrewarmTimer = setTimeout(
    () => {
      searchPrewarmTimer = null;
      try {
        getMemoryV2Service().prewarmSessionSearchIndex();
      } catch (error) {
        console.warn('[memory-v2] session search prewarm failed:', error);
      }
    },
    Math.max(0, delayMs)
  );
  searchPrewarmTimer.unref?.();
}

export async function shutdownMemoryService(): Promise<void> {
  closeMemoryDb();
}

export function notifyMemoryChanged(): void {
  try {
    onMemoryChanged?.();
  } catch {}
}

/** 删会话时同步清理 Memory v2 的 session_cursors、搜索缓存与冻结快照侧车（best-effort，不建空库） */
export function forgetMemorySession(sessionId: string): void {
  try {
    getMemoryV2Service().forgetSession(sessionId);
    rmSync(memorySnapshotSidecarPath(path.dirname(sessionsRoot()), sessionId), { force: true });
  } catch (error) {
    // 索引没清掉时隐身会话仍可能被整理：留一条结构化 warn 便于定位，不落正文
    console.warn('[memory] forget session failed', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** 子会话（coworker `${parentId}::cw-x` / enso child）归属父会话所在项目。 */
export function rootSessionId(identity: SessionIdentity | ChildSessionIdentity): string {
  const parent = (identity as ChildSessionIdentity).parent?.sessionId;
  const id = parent ?? identity.sessionId;
  const sep = id.indexOf('::');
  return sep === -1 ? id : id.slice(0, sep);
}

// ---- 配置同步 ----

export function syncMemoryEmbeddingFromSettings(_state: Record<string, unknown>): void {
  // v2 零 Embedding，无需配置
}

export function syncMemoryDistillFromSettings(state: Record<string, unknown>): void {
  const disabled = Array.isArray(state.disabledBuiltinTools)
    ? state.disabledBuiltinTools.includes('memory')
    : false;
  autoDreamEnabled = state.memoryDistillEnabled === true && !disabled;
  deepDreamEnabled = state.memoryDeepDreamEnabled === true && !disabled;
  syncIdleDreamTimer();
}

export function syncMemoryKgFromSettings(_state: Record<string, unknown>): void {}
export function syncMemoryReconcileFromSettings(_state: Record<string, unknown>): void {}
export function syncMemoryForgettingFromSettings(_state: Record<string, unknown>): void {}

export function configureMemoryDistill(next: Partial<MemoryDistillConfig>): void {
  if (next.complete !== undefined) {
    llmResolver = next.complete ? async () => (await next.complete!()) ?? null : async () => null;
  }
  if (next.enabled !== undefined) {
    autoDreamEnabled = next.enabled;
    syncIdleDreamTimer();
  }
  if (next.deepEnabled !== undefined) {
    deepDreamEnabled = next.deepEnabled;
  }
}

export function configureMemoryKg(_next: Partial<MemoryKgConfig>): void {}
export function configureMemoryEmbedding(_next: Partial<MemoryEmbeddingConfig>): void {}
export function syncLocalChatFromSettings(_state: Record<string, unknown>): void {}

export async function forgettingSettings(): Promise<ForgettingSettings> {
  return {
    decayEnabled: false,
    markCandidates: false,
    autoArchive: false,
    staleDays: 90,
    maxImportance: 0.5,
    intervalDays: 7,
  } as unknown as ForgettingSettings;
}
