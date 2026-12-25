import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  parseRestartCheckpoint,
  RESTART_CHECKPOINT_FILE,
  type RestartCheckpointEntry,
} from '@shared/gracefulRestart';
import {
  type RestartManifest,
  type RestartManifestEntry,
  takeRestartManifest,
} from './restartManifest';

/** 断点里停在安全点的子会话：子代理 Run 据此在重启后接着跑 */
export type ColdRestartChild = Pick<
  RestartCheckpointEntry,
  'sessionId' | 'generation' | 'nextStep'
>;

/** 清单里的会话已删除 / 归档：冷启动重开它时的错误 */
export const CONVERSATION_UNAVAILABLE = 'conversation unavailable';

export interface ColdRestartPlan {
  /** 交给第一代 worker 的断点文件（RESTART_CHECKPOINT_ENV） */
  checkpointFile: string;
  manifest: RestartManifest;
  /** 停在模型请求前、冷启动要主动续跑的会话 */
  resume: RestartManifestEntry[];
  children: ColdRestartChild[];
}

/** 清单与配套断点都在才接管；任一缺失或对不上就都不用，会话照常按需恢复 */
export function loadColdRestartPlan(dataDir: string, now = Date.now()): ColdRestartPlan | null {
  const manifest = takeRestartManifest(dataDir, now);
  if (!manifest) return null;
  const checkpointFile = path.join(dataDir, RESTART_CHECKPOINT_FILE);
  let checkpoint: ReturnType<typeof parseRestartCheckpoint> = null;
  try {
    checkpoint = parseRestartCheckpoint(JSON.parse(readFileSync(checkpointFile, 'utf8')));
  } catch {}
  if (checkpoint?.writtenAt !== manifest.checkpointWrittenAt) {
    console.warn('[graceful-restart] 恢复清单没有配套的断点，冷启动不续跑');
    return null;
  }
  return {
    checkpointFile,
    manifest,
    resume: manifest.sessions.filter((entry) => entry.nextStep === 'model-request'),
    children: checkpoint.sessions
      .filter((entry) => entry.sessionId.includes('::') && entry.toolsInFlight.length === 0)
      .map(({ sessionId, generation, nextStep }) => ({ sessionId, generation, nextStep })),
  };
}

let plan: ColdRestartPlan | null | undefined;

/** 启动时读一次（读到即归档），之后只取缓存 */
export function coldRestartPlan(dataDir: string): ColdRestartPlan | null {
  if (plan === undefined) {
    try {
      plan = loadColdRestartPlan(dataDir);
    } catch (error) {
      console.error('[graceful-restart] 读取恢复清单失败:', error);
      plan = null;
    }
  }
  return plan;
}

/** 清单里正在等安全点子代理自动续跑的父会话（父会话本身在 await-user，子会话在 model-request） */
function coldResumedSubagentOwners(current: ColdRestartPlan | null): Set<string> {
  const owners = new Set<string>();
  if (!current) return owners;
  const manifestIds = new Set(current.manifest.sessions.map((entry) => entry.sessionId));
  for (const child of current.children) {
    if (child.nextStep !== 'model-request') continue;
    const sep = child.sessionId.indexOf('::');
    if (sep <= 0) continue;
    const ownerId = child.sessionId.slice(0, sep);
    if (manifestIds.has(ownerId)) owners.add(ownerId);
  }
  return owners;
}

/** 冷启动会自动续跑的会话（含等子代理自动续跑的父会话）：退出 / 更新的中断记录要跳过它们 */
export function coldResumedSessionIds(
  current: ColdRestartPlan | null = plan ?? null
): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!current) return ids;
  for (const entry of current.resume) ids.add(entry.sessionId);
  for (const ownerId of coldResumedSubagentOwners(current)) ids.add(ownerId);
  return ids;
}

/** 冷启动断点里停在安全点的子会话（没有接管的清单时为空） */
export function coldRestartChildren(): readonly ColdRestartChild[] {
  return plan?.children ?? [];
}

const woken = new Set<string>();

/**
 * worker 请求叫醒（认回的后台命令在空闲会话里结束）：按清单重走 spawn，不续跑；
 * 清单里没有的、冷启动本就在续跑的、已叫过的都不重复打开
 */
export async function wakeColdRestartSession(
  sessionId: string,
  resume: (entry: RestartManifestEntry) => Promise<{ ok: boolean; error?: string }>,
  current: ColdRestartPlan | null = plan ?? null
): Promise<{ ok: boolean; error?: string }> {
  const entry = current?.manifest.sessions.find((item) => item.sessionId === sessionId);
  if (!entry) return { ok: false, error: 'not in restart manifest' };
  if (entry.nextStep === 'model-request') return { ok: false, error: 'resumed by cold restart' };
  if (woken.has(sessionId)) return { ok: false, error: 'already woken' };
  woken.add(sessionId);
  return resume(entry).catch((error: unknown) => ({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  }));
}

/**
 * 子代理 Run 被重启打断、父会话还不知情：父会话只在就绪时由 recoverOwner 补通知，
 * 冷启动不续跑的父会话（等用户）要叫醒一次，否则要等有人打开它才知道
 */
export async function wakeColdRestartOwners(
  ownerIds: Iterable<string>,
  resume: (entry: RestartManifestEntry) => Promise<{ ok: boolean; error?: string }>,
  current: ColdRestartPlan | null = plan ?? null,
  /** 父会话已删除 / 归档：它名下的 Run 不再等它 */
  onUnavailable?: (sessionId: string) => void
): Promise<void> {
  const subagentOwners = coldResumedSubagentOwners(current);
  for (const sessionId of new Set(ownerIds)) {
    if (subagentOwners.has(sessionId)) resumeOutstanding.add(sessionId);
    const result = await wakeColdRestartSession(sessionId, resume, current);
    console.log(
      `[graceful-restart] wake owner of interrupted subagent runs ${sessionId.slice(0, 8)} ${result.ok ? 'ok' : `skipped: ${result.error}`}`
    );
    if (
      !result.ok &&
      subagentOwners.has(sessionId) &&
      result.error !== 'resumed by cold restart' &&
      result.error !== 'already woken'
    ) {
      failColdResume(sessionId, result.error ?? 'wake failed');
    }
    if (result.error === CONVERSATION_UNAVAILABLE) onUnavailable?.(sessionId);
  }
}

/** 「正在恢复会话」最多挡这么久：恢复卡住也要让用户能用 */
export const COLD_RESUME_OVERLAY_TIMEOUT_MS = 30_000;

let resumePending: Set<string> | null = null;
let endResume: (() => void) | undefined;

/**
 * 有会话要续跑就开「正在恢复会话」：清单里要续跑的会话全部结算（worker 报 parent-ready、spawn 被拒，
 * 或派发失败）即关；到上限还没结算完也关并记日志。没有要续跑的会话不开，免得每次启动都闪一下
 */
export function trackColdResume(
  current: ColdRestartPlan | null,
  setResuming: (resuming: boolean) => void,
  timeoutMs = COLD_RESUME_OVERLAY_TIMEOUT_MS
): void {
  endResume?.();
  const pending = new Set(current?.resume.map((entry) => entry.sessionId));
  if (pending.size === 0) return;
  const end = () => {
    if (resumePending !== pending) return;
    resumePending = null;
    endResume = undefined;
    clearTimeout(timer);
    setResuming(false);
  };
  const timer = setTimeout(() => {
    console.warn(
      `[graceful-restart] 恢复会话 ${timeoutMs / 1000}s 未完成，关掉恢复提示；未就绪：${[...pending].map((id) => id.slice(0, 8)).join(', ')}`
    );
    end();
  }, timeoutMs);
  resumePending = pending;
  endResume = end;
  setResuming(true);
}

/** 一个续跑会话有了结果（就绪 / 失败）；清单外的、已结算的忽略 */
export function settleColdResume(sessionId: string): void {
  if (!resumePending?.delete(sessionId)) return;
  if (resumePending.size === 0) endResume?.();
}

/** 还没就绪也没失败的续跑会话；续跑失败的会话与原因 */
const resumeOutstanding = new Set<string>();
const resumeFailures = new Map<string, string>();
const resumeFailureListeners = new Set<(sessionId: string, error: string) => void>();

/** 续跑会话就绪（worker 报 parent-ready） */
export function coldResumeReady(sessionId: string): void {
  resumeOutstanding.delete(sessionId);
  settleColdResume(sessionId);
}

/** 续跑会话没接上（派发失败或 spawn 被拒）：每个会话报一次；已就绪的、清单外的不算 */
export function failColdResume(sessionId: string, error: string): void {
  settleColdResume(sessionId);
  if (!resumeOutstanding.delete(sessionId)) return;
  resumeFailures.set(sessionId, error);
  for (const listener of resumeFailureListeners) listener(sessionId, error);
}

/** 订阅续跑失败：已经失败的立即补报（秘书宿主晚于续跑启动）；返回退订 */
export function onColdResumeFailed(
  listener: (sessionId: string, error: string) => void
): () => void {
  resumeFailureListeners.add(listener);
  for (const [sessionId, error] of resumeFailures) listener(sessionId, error);
  return () => resumeFailureListeners.delete(listener);
}

/** 崩溃自动续跑的时间窗口：仅对 2 小时内被异常中断的生成中会话自动续跑 */
export const CRASH_RESUME_RECENCY_WINDOW_MS = 2 * 60 * 60 * 1000;
/** 启动后等待基础状态稳定的延迟：10 秒 */
export const CRASH_RESUME_SETTLE_DELAY_MS = 10_000;
/** 崩溃循环防护窗口：10 分钟内同一会话恢复达到上限即熔断 */
export const CRASH_LOOP_WINDOW_MS = 10 * 60 * 1000;
/** 10 分钟内同一会话恢复达到 >= 2 次时停止自动续跑，改由用户手动恢复 */
export const CRASH_LOOP_MAX_RECOVERIES = 2;
/** 崩溃恢复历史落盘文件名（位于 agent dataDir 下） */
export const CRASH_RECOVERY_HISTORY_FILE = 'crash-recovery-history.json';

export type CrashRecoveryHistory = Record<string, number[]>;

export interface CrashAutoResumeCandidate {
  sessionId: string;
  exitAt: number;
}

export interface CrashAutoResumeDecision {
  autoResume: string[];
  interrupted: Array<{ sessionId: string; reason: 'stale' | 'crash-loop' }>;
}

/** 异常退出时刻是否落在 2 小时自动续跑窗口内 */
export function isWithinCrashResumeWindow(exitAt: number, now = Date.now()): boolean {
  if (!Number.isFinite(exitAt) || exitAt <= 0) return false;
  const age = now - exitAt;
  return age >= 0 && age <= CRASH_RESUME_RECENCY_WINDOW_MS;
}

/** 仅保留最近 10 分钟内的恢复时间戳 */
export function pruneCrashRecoveryTimestamps(
  timestamps: readonly number[],
  now = Date.now()
): number[] {
  const cutoff = now - CRASH_LOOP_WINDOW_MS;
  return timestamps.filter(
    (ts) => typeof ts === 'number' && Number.isFinite(ts) && ts >= cutoff && ts <= now
  );
}

/** 同一会话 10 分钟内已恢复 >= 2 次则触发防循环熔断 */
export function isCrashLoopTripped(timestamps: readonly number[], now = Date.now()): boolean {
  return pruneCrashRecoveryTimestamps(timestamps, now).length >= CRASH_LOOP_MAX_RECOVERIES;
}

function parseCrashRecoveryHistory(raw: unknown, now: number): CrashRecoveryHistory {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: CrashRecoveryHistory = {};
  for (const [sessionId, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!sessionId || !Array.isArray(list)) continue;
    const recent = pruneCrashRecoveryTimestamps(
      list.filter((item): item is number => typeof item === 'number'),
      now
    );
    if (recent.length > 0) result[sessionId] = recent;
  }
  return result;
}

export function readCrashRecoveryHistory(dataDir: string, now = Date.now()): CrashRecoveryHistory {
  try {
    const raw = JSON.parse(readFileSync(path.join(dataDir, CRASH_RECOVERY_HISTORY_FILE), 'utf8'));
    return parseCrashRecoveryHistory(raw, now);
  } catch {
    return {};
  }
}

function writeCrashRecoveryHistory(dataDir: string, history: CrashRecoveryHistory): void {
  mkdirSync(dataDir, { recursive: true });
  const target = path.join(dataDir, CRASH_RECOVERY_HISTORY_FILE);
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, JSON.stringify(history), { mode: 0o600 });
  renameSync(tmp, target);
}

/** 检查单个崩溃中断会话是否允许自动续跑（2 小时时效 + 10 分钟防崩溃循环） */
export function canAutoResumeAfterCrash(
  dataDir: string,
  sessionId: string,
  exitAt: number,
  now = Date.now()
): { eligible: boolean; reason?: 'stale' | 'crash-loop' } {
  if (!isWithinCrashResumeWindow(exitAt, now)) return { eligible: false, reason: 'stale' };
  const history = readCrashRecoveryHistory(dataDir, now);
  if (isCrashLoopTripped(history[sessionId] ?? [], now)) {
    return { eligible: false, reason: 'crash-loop' };
  }
  return { eligible: true };
}

/**
 * 尝试为崩溃中断会话登记一次自动恢复；若 10 分钟内已达到上限则拒绝并返回 allowed=false。
 * 在真正发起恢复前写入磁盘，保证续跑期间再次崩溃也能被下一次启动感知。
 */
export function recordCrashRecoveryAttempt(
  dataDir: string,
  sessionId: string,
  now = Date.now()
): { allowed: boolean; attemptsInWindow: number } {
  const history = readCrashRecoveryHistory(dataDir, now);
  const recent = pruneCrashRecoveryTimestamps(history[sessionId] ?? [], now);
  if (recent.length >= CRASH_LOOP_MAX_RECOVERIES) {
    return { allowed: false, attemptsInWindow: recent.length };
  }
  const updated = [...recent, now];
  history[sessionId] = updated;
  try {
    writeCrashRecoveryHistory(dataDir, history);
  } catch {}
  return { allowed: true, attemptsInWindow: updated.length };
}

/** 批量筛选崩溃中断会话：允许自动续跑的先记账，超期或触发防循环保护的降级为 interrupted 展示 */
export function planCrashAutoResume(
  dataDir: string,
  candidates: readonly CrashAutoResumeCandidate[],
  now = Date.now()
): CrashAutoResumeDecision {
  const autoResume: string[] = [];
  const interrupted: Array<{ sessionId: string; reason: 'stale' | 'crash-loop' }> = [];
  const history = readCrashRecoveryHistory(dataDir, now);
  let dirty = false;

  for (const candidate of candidates) {
    if (!isWithinCrashResumeWindow(candidate.exitAt, now)) {
      interrupted.push({ sessionId: candidate.sessionId, reason: 'stale' });
      continue;
    }
    const recent = pruneCrashRecoveryTimestamps(history[candidate.sessionId] ?? [], now);
    if (recent.length >= CRASH_LOOP_MAX_RECOVERIES) {
      interrupted.push({ sessionId: candidate.sessionId, reason: 'crash-loop' });
      continue;
    }
    history[candidate.sessionId] = [...recent, now];
    dirty = true;
    autoResume.push(candidate.sessionId);
  }

  if (dirty) {
    try {
      writeCrashRecoveryHistory(dataDir, history);
    } catch {}
  }
  return { autoResume, interrupted };
}

/** 逐个重走 spawn；单个失败只记日志并报续跑失败，不影响其他会话；派发失败的直接算结算，不等 worker */
export async function resumeColdRestartSessions(
  current: ColdRestartPlan,
  resume: (entry: RestartManifestEntry) => Promise<{ ok: boolean; error?: string }>,
  options?: { crashGuardDir?: string; now?: number }
): Promise<void> {
  resumeOutstanding.clear();
  resumeFailures.clear();
  for (const entry of current.resume) resumeOutstanding.add(entry.sessionId);
  for (const entry of current.resume) {
    if (options?.crashGuardDir) {
      const attempt = recordCrashRecoveryAttempt(
        options.crashGuardDir,
        entry.sessionId,
        options.now
      );
      if (!attempt.allowed) {
        console.warn(
          `[graceful-restart] skip auto-resume for ${entry.sessionId.slice(0, 8)}: crash loop protection triggered`
        );
        failColdResume(entry.sessionId, 'crash loop protection triggered');
        continue;
      }
    }
    const result = await resume(entry).catch((error: unknown) => ({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }));
    console.log(
      `[graceful-restart] cold resume ${entry.sessionId.slice(0, 8)} ${result.ok ? 'ok' : `failed: ${result.error}`}`
    );
    if (!result.ok) failColdResume(entry.sessionId, result.error ?? 'resume failed');
  }
}
