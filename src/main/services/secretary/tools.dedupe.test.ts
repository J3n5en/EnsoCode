import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SecretaryOpResult } from './tools';

vi.mock('./secretaries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./secretaries')>()),
  secretaryContext: (id: string) =>
    id === 'known' ? { id: 'known', dir: '/nonexistent/secretary', projectId: 'p-sec' } : null,
}));

/** Main 建一个会话要多久由测试定；每建一次发一个新会话 id */
const creation = { delayMs: 0, fail: false, count: 0 };

async function createOnce(): Promise<SecretaryOpResult> {
  await new Promise((resolve) => setTimeout(resolve, creation.delayMs));
  creation.count += 1;
  if (creation.fail) return { ok: false, error: 'branch already exists: fix/x' };
  return { ok: true, result: { status: 'created', conversationId: `c-${creation.count}` } };
}

vi.mock('./dispatch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./dispatch')>()),
  dispatchPortsFor: () => ({}),
  createSecretaryDispatchHandlers: () => ({
    session_create: createOnce,
    todo_item_dispatch: createOnce,
  }),
}));

const { invokeSecretaryOp } = await import('./tools');

/** 每条用例一个秘书会话：上一条记下的结果不串到下一条 */
let CTX = { secretaryConversationId: 'sec-0', secretaryId: 'known' };
let caseNo = 0;
const PARAMS = { projectId: 'p1', prompt: '修 bug', worktree: true };
const SLOW_MS = 10 * 60_000;

describe('建会话的秘书工具：同一请求重试不重复建', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(creation, { delayMs: 0, fail: false, count: 0 });
    caseNo += 1;
    CTX = { secretaryConversationId: `sec-${caseNo}`, secretaryId: 'known' };
  });
  afterEach(() => vi.useRealTimers());

  it('上一次还在建时同参重试：并入同一次，只建一个会话', async () => {
    creation.delayMs = SLOW_MS;
    const first = invokeSecretaryOp('session_create', PARAMS, CTX);
    const retry = invokeSecretaryOp('session_create', { ...PARAMS }, CTX);
    await vi.advanceTimersByTimeAsync(SLOW_MS);
    expect(await first).toEqual({
      ok: true,
      result: { status: 'created', conversationId: 'c-1' },
    });
    expect(await retry).toEqual({
      ok: true,
      result: { status: 'created', conversationId: 'c-1', deduplicated: true },
    });
    expect(creation.count).toBe(1);
  });

  it('调用方等超时后才建好：之后同参重试拿到那个会话，不再建', async () => {
    for (const op of ['session_create', 'todo_item_dispatch'] as const) {
      Object.assign(creation, { delayMs: SLOW_MS, count: 0 });
      const params = op === 'session_create' ? PARAMS : { todoId: 't1' };
      const first = invokeSecretaryOp(op, params, CTX);
      await vi.advanceTimersByTimeAsync(SLOW_MS);
      await first;
      creation.delayMs = 0;
      const retry = invokeSecretaryOp(op, { ...params }, CTX);
      await vi.advanceTimersByTimeAsync(0);
      expect(await retry, op).toEqual({
        ok: true,
        result: { status: 'created', conversationId: 'c-1', deduplicated: true },
      });
      expect(creation.count, op).toBe(1);
    }
  });

  it('上一次按时返回了结果：同参再调是有意的新派发，照常再建', async () => {
    const first = invokeSecretaryOp('session_create', PARAMS, CTX);
    await vi.advanceTimersByTimeAsync(0);
    await first;
    const second = invokeSecretaryOp('session_create', PARAMS, CTX);
    await vi.advanceTimersByTimeAsync(0);
    expect(await second).toEqual({
      ok: true,
      result: { status: 'created', conversationId: 'c-2' },
    });
    expect(creation.count).toBe(2);
  });

  it('超时后建失败不记账：重试真的再执行一次', async () => {
    Object.assign(creation, { delayMs: SLOW_MS, fail: true });
    const first = invokeSecretaryOp('session_create', PARAMS, CTX);
    await vi.advanceTimersByTimeAsync(SLOW_MS);
    expect((await first).ok).toBe(false);
    Object.assign(creation, { delayMs: 0, fail: false });
    const retry = invokeSecretaryOp('session_create', PARAMS, CTX);
    await vi.advanceTimersByTimeAsync(0);
    expect(await retry).toEqual({
      ok: true,
      result: { status: 'created', conversationId: 'c-2' },
    });
  });

  it('参数不同或换了秘书会话不合并', async () => {
    creation.delayMs = SLOW_MS;
    const calls = [
      invokeSecretaryOp('session_create', PARAMS, CTX),
      invokeSecretaryOp('session_create', { ...PARAMS, prompt: '修另一个 bug' }, CTX),
      invokeSecretaryOp('session_create', PARAMS, {
        ...CTX,
        secretaryConversationId: `${CTX.secretaryConversationId}-other`,
      }),
    ];
    await vi.advanceTimersByTimeAsync(SLOW_MS);
    await Promise.all(calls);
    expect(creation.count).toBe(3);
  });
});
