import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { app } from '@platform';
import {
  activeReviewWindowYear,
  aggregateYearOverview,
  defaultReviewYear,
  isYearInReviewEligible,
} from '@shared/yearInReview/aggregate';
import type {
  YearInReviewGenerateRequest,
  YearInReviewGenerateResult,
  YearInReviewNudgeInfo,
  YearInReviewOverview,
  YearInReviewOverviewResult,
  YearInReviewProgressEvent,
  YearReview,
} from '@shared/yearInReview/types';
import { completeText, isAgentWorkerReady, resolveModelSelection } from '../agentHost';
import { readStoredOauthCredentialKeys } from '../oauthProviders';
import { loadUsageProjectAliases } from '../usage/aliases';
import { secretaryDispatchedFiles } from '../usage/dispatched';
import { loadMergedUsage } from '../usage/usageService';
import { runYearInReviewArchivist, UnusableStoryError } from './archivistRunner';
import { findYearMoments } from './moments';
import { readNudgeSnapshot, writeNudgeSnapshot } from './nudgeSnapshot';
import { scanYearSessionArchive, type YearSessionArchive } from './sessionArchive';

/** 1 版混进了失败的兜底稿和没核对过的引语，2 版没存生成时的统计，3 版不围绕时刻写；升版作废 */
const CACHE_VERSION = 4;

interface YearInReviewCacheFile {
  version: typeof CACHE_VERSION;
  byKey: Record<string, YearReview>;
  latestByYear: Record<string, string>;
}

const CACHE_FILE = 'story-cache.json';
/** 单次请求总上限：终稿有几千 token，慢模型要留足时间，但不能无限等 */
const STORY_TIMEOUT_MS = 300_000;
/** 流式空闲上限：超过这么久没有任何模型事件就判定卡死，换候选/报超时 */
const STORY_IDLE_TIMEOUT_MS = 90_000;
const inflight = new Map<string, AbortController>();

function classifyStoryError(error: unknown): {
  code: 'invalid-output' | 'model-timeout' | 'empty-output' | 'model-error';
  error: string;
} {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof UnusableStoryError) return { code: 'invalid-output', error: message };
  if (/empty completion/i.test(message)) return { code: 'empty-output', error: message };
  if (/timed out|timeout|no response for/i.test(message)) {
    return { code: 'model-timeout', error: message };
  }
  return { code: 'model-error', error: message };
}

function dataDir(): string {
  return path.join(app.getPath('userData'), 'year-in-review');
}

function cachePath(): string {
  return path.join(dataDir(), CACHE_FILE);
}

function emptyCache(): YearInReviewCacheFile {
  return { version: CACHE_VERSION, byKey: {}, latestByYear: {} };
}

function readCache(): YearInReviewCacheFile {
  try {
    const raw = JSON.parse(readFileSync(cachePath(), 'utf8')) as Partial<YearInReviewCacheFile>;
    if (raw && raw.version === CACHE_VERSION && raw.byKey && typeof raw.byKey === 'object') {
      return {
        version: CACHE_VERSION,
        byKey: raw.byKey,
        latestByYear:
          raw.latestByYear && typeof raw.latestByYear === 'object' ? raw.latestByYear : {},
      };
    }
  } catch {
    // 首次无缓存或坏文件：静默重建
  }
  return emptyCache();
}

function writeCache(cache: YearInReviewCacheFile): void {
  const file = cachePath();
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf8');
  renameSync(tmp, file);
}

function storyKey(
  req: Pick<
    YearInReviewGenerateRequest,
    'year' | 'providerId' | 'modelId' | 'tone' | 'allowHistory' | 'locale'
  >
): string {
  return [
    req.year,
    req.providerId,
    req.modelId,
    req.tone,
    req.allowHistory ? 'h' : 'm',
    req.locale,
  ].join(':');
}

/** 首次统计要读完整个用量账本，等启动忙完再算 */
const NUDGE_COMPUTE_DELAY_MS = 15_000;
let nudgeInflight: Promise<YearInReviewNudgeInfo> | null = null;

async function computeNudge(year: number): Promise<YearInReviewNudgeInfo> {
  await new Promise((resolve) => setTimeout(resolve, NUDGE_COMPUTE_DELAY_MS));
  const now = Date.now();
  const { records, activity, pricing } = await loadMergedUsage(now);
  const overview = aggregateYearOverview(records, activity, pricing, year, now);
  const info: YearInReviewNudgeInfo = {
    year,
    inWindow: true,
    eligible: isYearInReviewEligible(overview.totals.sessions, overview.activeDays),
    sessions: overview.totals.sessions,
    activeDays: overview.activeDays,
    peakDay: overview.peakDay?.day ?? null,
    availableYears: overview.availableYears,
  };
  await writeNudgeSnapshot(dataDir(), info, now);
  return info;
}

/** 启动时调用：窗口外不统计；窗口内先用上次的结果，超过一天才在后台重算 */
export async function getYearInReviewNudge(now = Date.now()): Promise<YearInReviewNudgeInfo> {
  const windowYear = activeReviewWindowYear(now);
  const year = windowYear ?? defaultReviewYear(now);
  const none: YearInReviewNudgeInfo = {
    year,
    inWindow: windowYear !== null,
    eligible: false,
    sessions: 0,
    activeDays: 0,
    peakDay: null,
    availableYears: [year],
  };
  if (windowYear === null) return none;

  const snapshot = await readNudgeSnapshot(dataDir(), year, now);
  if (snapshot?.fresh) return snapshot.info;
  nudgeInflight ??= computeNudge(year).finally(() => {
    nudgeInflight = null;
  });
  const computed = nudgeInflight.catch(() => none);
  return snapshot ? snapshot.info : computed;
}

interface YearContext {
  overview: YearInReviewOverview;
  archive: YearSessionArchive;
}

/** 看总结、换口吻、生成故事会连着用同一份数据，短时间内不重复统计 */
const CONTEXT_TTL_MS = 5 * 60_000;
let context: { year: number; loadedAt: number; value: Promise<YearContext> } | null = null;
let contextTimer: ReturnType<typeof setTimeout> | undefined;

async function computeYearContext(year: number, now: number): Promise<YearContext> {
  const { dir, records, activity, pricing, ownSessions } = await loadMergedUsage(now);
  const archive = await scanYearSessionArchive(
    dir,
    year,
    loadUsageProjectAliases(),
    secretaryDispatchedFiles()
  );
  const scanned = new Set(archive.extras.scannedSessionIds);
  const overview = aggregateYearOverview(records, activity, pricing, year, now, {
    ...archive.extras,
    // 文件已删的会话只剩账本里记下的发言时间
    ownSessions: [
      ...(archive.extras.ownSessions ?? []),
      ...ownSessions.filter((s) => !scanned.has(s.sessionId)),
    ],
    scannedSessionIds: [...scanned, ...ownSessions.map((s) => s.sessionId)],
  });
  return {
    archive,
    overview: { ...overview, moments: findYearMoments(archive.utterances, overview.daily) },
  };
}

function loadYearContext(year: number, now = Date.now()): Promise<YearContext> {
  if (context && context.year === year && now - context.loadedAt < CONTEXT_TTL_MS) {
    return context.value;
  }
  const entry = { year, loadedAt: now, value: computeYearContext(year, now) };
  context = entry;
  const release = () => {
    if (context === entry) context = null;
  };
  entry.value.catch(release);
  clearTimeout(contextTimer);
  contextTimer = setTimeout(release, CONTEXT_TTL_MS);
  contextTimer.unref?.();
  return entry.value;
}

export async function getYearInReviewOverview(
  requestedYear?: number
): Promise<YearInReviewOverviewResult> {
  try {
    const year =
      typeof requestedYear === 'number' && Number.isInteger(requestedYear)
        ? requestedYear
        : defaultReviewYear();
    const { overview } = await loadYearContext(year);
    const cache = readCache();
    const latestKey = cache.latestByYear[String(year)];
    const cachedReview = latestKey ? (cache.byKey[latestKey] ?? null) : null;
    return { ok: true, overview, cachedReview };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function abortYearInReviewGeneration(requestId: string): boolean {
  const controller = inflight.get(requestId);
  if (!controller) return false;
  controller.abort();
  inflight.delete(requestId);
  return true;
}

export async function generateYearInReviewStory(
  req: YearInReviewGenerateRequest,
  onProgress: (event: YearInReviewProgressEvent) => void,
  forceRefresh = false
): Promise<YearInReviewGenerateResult> {
  const key = storyKey(req);
  if (!forceRefresh) {
    const cache = readCache();
    const hit = cache.byKey[key];
    if (hit) {
      cache.latestByYear[String(req.year)] = key;
      try {
        writeCache(cache);
      } catch {
        // 忽略缓存写失败
      }
      return { ok: true, review: hit, fromCache: true };
    }
  }

  if (!isAgentWorkerReady()) {
    return { ok: false, code: 'model-error', error: 'Agent worker is not running.' };
  }

  let credentialKeys: ReadonlySet<string>;
  try {
    credentialKeys = await readStoredOauthCredentialKeys();
  } catch {
    return { ok: false, code: 'model-error', error: 'Model credentials unavailable.' };
  }

  const resolved = resolveModelSelection(req.providerId, req.modelId, credentialKeys);
  if (!resolved.ok) {
    return { ok: false, code: 'model-error', error: resolved.error };
  }

  const controller = new AbortController();
  inflight.set(req.requestId, controller);

  try {
    const { overview, archive } = await loadYearContext(req.year);
    if (controller.signal.aborted) {
      return { ok: false, code: 'aborted', error: 'aborted' };
    }

    const story = await runYearInReviewArchivist(
      {
        requestId: req.requestId,
        overview,
        archive,
        tone: req.tone,
        allowHistory: req.allowHistory,
        locale: req.locale,
        modelId: req.modelId,
        providerId: req.providerId,
        signal: controller.signal,
      },
      {
        onProgress,
        complete: ({ systemPrompt, userText, messages, signal, maxTokens, onText }) =>
          completeText({
            systemPrompt,
            userText,
            messages,
            candidates: [resolved.selection.config],
            timeoutMs: STORY_TIMEOUT_MS,
            idleTimeoutMs: STORY_IDLE_TIMEOUT_MS,
            maxTokens,
            reasoning: 'off',
            reasoningMode: 'explicit',
            onText,
            signal,
          }),
      }
    );

    if (controller.signal.aborted) {
      return { ok: false, code: 'aborted', error: 'aborted' };
    }

    const cache = readCache();
    const review: YearReview = { overview, story };
    cache.byKey[key] = review;
    cache.latestByYear[String(req.year)] = key;
    try {
      writeCache(cache);
    } catch {
      // 写缓存失败不影响本次展示
    }
    return { ok: true, review, fromCache: false };
  } catch (error) {
    if (controller.signal.aborted || (error instanceof Error && error.message === 'aborted')) {
      return { ok: false, code: 'aborted', error: 'aborted' };
    }
    return { ok: false, ...classifyStoryError(error) };
  } finally {
    inflight.delete(req.requestId);
  }
}
