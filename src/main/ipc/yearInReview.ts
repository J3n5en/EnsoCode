import { ipcMain } from '@platform';
import { IPC_CHANNELS } from '@shared/types/ipc';
import {
  isYearInReviewTone,
  type YearInReviewGenerateRequest,
  type YearInReviewProgressEvent,
} from '@shared/yearInReview/types';
import { isMainRenderer } from '../services/renderers';
import {
  abortYearInReviewGeneration,
  generateYearInReviewStory,
  getYearInReviewNudge,
  getYearInReviewOverview,
} from '../services/yearInReview/service';

function parseGenerateRequest(raw: unknown): {
  request: YearInReviewGenerateRequest;
  forceRefresh: boolean;
} | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const requestId = typeof obj.requestId === 'string' ? obj.requestId.trim() : '';
  const year = typeof obj.year === 'number' && Number.isInteger(obj.year) ? obj.year : 0;
  const providerId = typeof obj.providerId === 'string' ? obj.providerId.trim() : '';
  const modelId = typeof obj.modelId === 'string' ? obj.modelId.trim() : '';
  if (!requestId || year < 2020 || year > 2100 || !providerId || !modelId) return null;
  if (!isYearInReviewTone(obj.tone)) return null;
  const allowHistory = obj.allowHistory !== false;
  const locale = obj.locale === 'en' ? 'en' : 'zh';
  const forceRefresh = obj.forceRefresh === true;
  return {
    request: { requestId, year, providerId, modelId, tone: obj.tone, allowHistory, locale },
    forceRefresh,
  };
}

export function registerYearInReviewHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.YEAR_IN_REVIEW_NUDGE, () => getYearInReviewNudge());

  ipcMain.handle(IPC_CHANNELS.YEAR_IN_REVIEW_OVERVIEW, (_event, year: unknown) => {
    const parsedYear =
      typeof year === 'number' && Number.isInteger(year) && year >= 2020 && year <= 2100
        ? year
        : undefined;
    return getYearInReviewOverview(parsedYear);
  });

  ipcMain.handle(IPC_CHANNELS.YEAR_IN_REVIEW_GENERATE, (event, raw: unknown) => {
    if (!isMainRenderer(event.sender.id)) {
      return { ok: false, code: 'invalid-request', error: 'not authorized' };
    }
    const parsed = parseGenerateRequest(raw);
    if (!parsed) {
      return { ok: false, code: 'invalid-request', error: 'Invalid year-in-review request.' };
    }
    const sendProgress = (progress: YearInReviewProgressEvent) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send(IPC_CHANNELS.YEAR_IN_REVIEW_PROGRESS, progress);
      }
    };
    return generateYearInReviewStory(parsed.request, sendProgress, parsed.forceRefresh);
  });

  ipcMain.handle(IPC_CHANNELS.YEAR_IN_REVIEW_ABORT, (event, requestId: unknown) => {
    if (!isMainRenderer(event.sender.id) || typeof requestId !== 'string' || !requestId.trim()) {
      return false;
    }
    return abortYearInReviewGeneration(requestId.trim());
  });
}
