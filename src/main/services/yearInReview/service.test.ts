import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  userData: '',
  completeText: vi.fn(),
  loadMergedUsage: vi.fn(),
}));

vi.mock('@platform', () => ({ app: { getPath: () => mocks.userData } }));
vi.mock('../../ipc/settings', () => ({ readPersistedConversations: () => ({}) }));
vi.mock('../agentHost', () => ({
  completeText: mocks.completeText,
  isAgentWorkerReady: () => true,
  resolveModelSelection: () => ({ ok: true, selection: { config: {} } }),
}));
vi.mock('../oauthProviders', () => ({ readStoredOauthCredentialKeys: async () => new Set() }));
vi.mock('../usage/aliases', () => ({ loadUsageProjectAliases: () => undefined }));
vi.mock('../usage/usageService', () => ({ loadMergedUsage: mocks.loadMergedUsage }));

const inWindow = new Date(2026, 11, 23, 12).getTime();
const request = {
  requestId: 'r',
  year: 2026,
  providerId: 'p',
  modelId: 'm',
  tone: 'roast',
  allowHistory: true,
  locale: 'zh',
} as const;

function usage(sessions: number) {
  return {
    dir: path.join(mocks.userData, 'sessions'),
    activity: [],
    ownSessions: [],
    pricing: {},
    records: Array.from({ length: sessions }, (_, i) => ({
      id: String(i),
      ts: inWindow - 1000,
      model: 'm',
      provider: 'p',
      project: 'x',
      sessionId: `s${i}`,
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
    })),
  };
}

async function freshService() {
  vi.resetModules();
  return import('./service');
}

beforeEach(() => {
  mocks.userData = mkdtempSync(path.join(tmpdir(), 'enso-yir-service-'));
  mocks.completeText.mockReset();
  mocks.loadMergedUsage.mockReset().mockImplementation(async () => usage(6));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(mocks.userData, { recursive: true, force: true });
});

describe('getYearInReviewNudge', () => {
  it('reads no usage outside the window', async () => {
    const { getYearInReviewNudge } = await freshService();
    const nudge = await getYearInReviewNudge(new Date(2026, 5, 1).getTime());
    expect(nudge).toMatchObject({ year: 2026, inWindow: false, eligible: false });
    expect(mocks.loadMergedUsage).not.toHaveBeenCalled();
  });

  it('computes once after a delay, then reuses the result on the next launch', async () => {
    vi.useFakeTimers({ now: inWindow, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const pending = (await freshService()).getYearInReviewNudge();
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
    expect(mocks.loadMergedUsage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await pending).toMatchObject({ eligible: true, sessions: 6, peakDay: '2026-12-23' });

    const next = await (await freshService()).getYearInReviewNudge(inWindow + 60_000);
    expect(next).toMatchObject({ eligible: true, sessions: 6 });
    expect(mocks.loadMergedUsage).toHaveBeenCalledTimes(1);
  });
});

describe('generateYearInReviewStory', () => {
  const cacheFile = () => path.join(mocks.userData, 'year-in-review', 'story-cache.json');

  it('reports unusable output and does not cache it, so the next open is not a fake story', async () => {
    const service = await freshService();
    mocks.completeText.mockResolvedValue('not json');
    expect(await service.generateYearInReviewStory(request, () => {})).toMatchObject({
      ok: false,
      code: 'invalid-output',
    });
    expect(existsSync(cacheFile())).toBe(false);
    expect(await service.getYearInReviewOverview(2026)).toMatchObject({
      ok: true,
      cachedReview: null,
    });
  });

  it('caches a real story and computes the year only once', async () => {
    const service = await freshService();
    mocks.completeText.mockResolvedValue('{"type":"submit","story":{"movieTitle":"片名"}}');
    await service.getYearInReviewOverview(2026);
    expect(await service.generateYearInReviewStory(request, () => {})).toMatchObject({ ok: true });
    expect(mocks.completeText).toHaveBeenCalledWith(
      expect.objectContaining({
        maxTokens: 6000,
        reasoning: 'off',
        reasoningMode: 'explicit',
        timeoutMs: 300_000,
        idleTimeoutMs: 90_000,
      })
    );
    expect(await service.getYearInReviewOverview(2026)).toMatchObject({
      cachedReview: { story: { movieTitle: '片名', isFallback: false } },
    });
    expect(mocks.loadMergedUsage).toHaveBeenCalledTimes(1);

    // 之后用量涨了，存下来的故事仍配它生成时的统计
    mocks.loadMergedUsage.mockImplementation(async () => usage(9));
    const later = await (await freshService()).getYearInReviewOverview(2026);
    expect(later).toMatchObject({
      overview: { totals: { sessions: 9 } },
      cachedReview: { overview: { totals: { sessions: 6 } } },
    });
  });

  it.each([
    ['model timeout', new Error('bailian/qwen4-max: timed out after 300s'), 'model-timeout'],
    [
      'empty completion',
      new Error(
        'bailian/deepseek-v4.1-flash-1214: empty completion (stop=length, thinking=120 chars)'
      ),
      'empty-output',
    ],
  ])('distinguishes %s from unusable output', async (_name, error, code) => {
    const service = await freshService();
    mocks.completeText.mockRejectedValue(error);
    expect(await service.generateYearInReviewStory(request, () => {})).toMatchObject({
      ok: false,
      code,
      error: error.message,
    });
  });
});
