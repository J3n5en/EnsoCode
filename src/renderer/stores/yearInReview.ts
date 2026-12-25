import { activeReviewWindowYear, defaultReviewYear } from '@shared/yearInReview/aggregate';
import type {
  YearInReviewGenerateRequest,
  YearInReviewGenerateResult,
  YearInReviewNudgeInfo,
  YearInReviewProgressEvent,
  YearReview,
} from '@shared/yearInReview/types';
import { create } from 'zustand';

const DISMISSED_KEY = 'enso-year-in-review-dismissed-year';
const SEEN_KEY = 'enso-year-in-review-seen-year';

function readStoredYear(key: string): number | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 2020 && n <= 2100 ? n : null;
  } catch {
    return null;
  }
}

function writeStoredYear(key: string, year: number): void {
  try {
    localStorage.setItem(key, String(year));
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}

export interface YearInReviewGenerationError {
  code: Extract<YearInReviewGenerateResult, { ok: false }>['code'];
  message: string;
}

export interface YearInReviewStoreState {
  open: boolean;
  year: number | undefined;
  nudge: YearInReviewNudgeInfo | null;
  dismissedYear: number | null;
  seenYear: number | null;
  generating: boolean;
  generatingYear: number | null;
  activeRequestId: string | null;
  progressSteps: YearInReviewProgressEvent[];
  generationError: YearInReviewGenerationError | null;
  /** 刚生成完、还没打开看的成品 */
  freshReview: YearReview | null;
}

export const useYearInReviewStore = create<YearInReviewStoreState>(() => ({
  open: false,
  year: undefined,
  nudge: null,
  dismissedYear: readStoredYear(DISMISSED_KEY),
  seenYear: readStoredYear(SEEN_KEY),
  generating: false,
  generatingYear: null,
  activeRequestId: null,
  progressSteps: [],
  generationError: null,
  freshReview: null,
}));

let progressSubscribed = false;

function ensureProgressSubscription(): void {
  if (progressSubscribed || typeof window === 'undefined') return;
  const api = window.electronAPI?.yearInReview;
  if (!api?.onProgress) return;
  progressSubscribed = true;
  api.onProgress((event) => {
    useYearInReviewStore.setState((state) => {
      if (event.requestId !== state.activeRequestId) return state;
      const idx = state.progressSteps.findIndex((item) => item.step === event.step);
      const nextSteps =
        idx >= 0
          ? state.progressSteps.map((item, i) => (i === idx ? event : item))
          : [...state.progressSteps, event];
      return { progressSteps: nextSteps };
    });
  });
}

export function openYearInReview(year?: number): void {
  const current = useYearInReviewStore.getState();
  const targetYear = year ?? current.nudge?.year;
  // 平时从设置进来看的是没过完的一年，不能把年底那次引导用掉
  const nudgeYear = current.nudge?.inWindow ? current.nudge.year : activeReviewWindowYear();
  const seen = targetYear !== undefined && targetYear === nudgeYear;
  if (seen) writeStoredYear(SEEN_KEY, targetYear);
  useYearInReviewStore.setState({
    open: true,
    year: targetYear,
    ...(seen ? { seenYear: targetYear } : {}),
  });
}

export function closeYearInReview(): void {
  if (useYearInReviewStore.getState().generating) {
    abortYearInReviewGeneration();
  }
  useYearInReviewStore.setState({ open: false, generationError: null });
}

export function consumeFreshYearReview(): YearReview | null {
  const review = useYearInReviewStore.getState().freshReview;
  if (review) useYearInReviewStore.setState({ freshReview: null });
  return review;
}

export function clearYearGenerationError(): void {
  useYearInReviewStore.setState({ generationError: null });
}

export async function runYearInReviewGeneration(
  request: YearInReviewGenerateRequest & { forceRefresh?: boolean }
): Promise<YearInReviewGenerateResult> {
  ensureProgressSubscription();
  const prevId = useYearInReviewStore.getState().activeRequestId;
  if (prevId) void window.electronAPI.yearInReview.abort(prevId);

  useYearInReviewStore.setState({
    generating: true,
    generatingYear: request.year,
    activeRequestId: request.requestId,
    progressSteps: [],
    generationError: null,
    freshReview: null,
  });

  const res = await window.electronAPI.yearInReview.generate(request).catch(
    (error: unknown): YearInReviewGenerateResult => ({
      ok: false,
      code: 'model-error',
      error: error instanceof Error ? error.message : String(error),
    })
  );
  const latest = useYearInReviewStore.getState();
  if (latest.activeRequestId !== request.requestId) return res;

  if (!res.ok) {
    useYearInReviewStore.setState({
      generating: false,
      generatingYear: null,
      activeRequestId: null,
      generationError: res.code === 'aborted' ? null : { code: res.code, message: res.error },
    });
    return res;
  }

  useYearInReviewStore.setState({
    generating: false,
    generatingYear: null,
    activeRequestId: null,
    generationError: null,
    freshReview: res.review,
  });
  return res;
}

export function abortYearInReviewGeneration(): void {
  const reqId = useYearInReviewStore.getState().activeRequestId;
  if (reqId) {
    void window.electronAPI?.yearInReview?.abort(reqId);
  }
  useYearInReviewStore.setState({
    generating: false,
    generatingYear: null,
    activeRequestId: null,
    progressSteps: [],
    generationError: null,
  });
}

export function setYearInReviewNudge(nudge: YearInReviewNudgeInfo | null): void {
  useYearInReviewStore.setState({ nudge });
}

export function dismissYearInReviewNudge(year: number): void {
  writeStoredYear(DISMISSED_KEY, year);
  useYearInReviewStore.setState({ dismissedYear: year });
}

/** 启动时要不要去统计引导数据：窗口外、今年已看过或收起都不必 */
export function shouldLoadYearNudge(now = Date.now()): boolean {
  const year = activeReviewWindowYear(now);
  if (year === null) return false;
  const { dismissedYear, seenYear } = useYearInReviewStore.getState();
  return dismissedYear !== year && seenYear !== year;
}

/** 常驻入口打开的年份；没统计过引导数据时按日期推算（1 月上旬仍是去年） */
export function reviewYearOf(state: YearInReviewStoreState): number {
  return state.nudge?.year ?? defaultReviewYear();
}

/** 仅侧边栏低侵入引导：年底窗口内 + 达数据门槛 + 当年尚未看过或收起 */
export function isOuterYearNudgeVisible(state: YearInReviewStoreState): boolean {
  const nudge = state.nudge;
  if (!nudge?.inWindow || !nudge.eligible) return false;
  if (state.dismissedYear === nudge.year || state.seenYear === nudge.year) return false;
  return true;
}
