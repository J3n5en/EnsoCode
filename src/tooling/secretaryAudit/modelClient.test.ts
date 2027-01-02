import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Api, AssistantMessage, Context, Model } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BudgetExceeded, readLedger, recordSpend, reservedSpend, totalSpent } from './budget';
import {
  type CompleteRequest,
  createModelClient,
  LocalOnlyRefused,
  localOnlyEnabled,
  ModelConfigError,
  resolveDefaultModel,
} from './modelClient';

let auditDir = '';
let appDir = '';
const saved = {
  audit: process.env.ENSO_SECRETARY_AUDIT_DIR,
  app: process.env.ENSO_APP_DATA_DIR,
  local: process.env.ENSO_SECRETARY_AUDIT_LOCAL_ONLY,
};
const restore = (key: string, value: string | undefined) => {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
};

beforeEach(() => {
  auditDir = mkdtempSync(join(tmpdir(), 'audit-mc-'));
  appDir = mkdtempSync(join(tmpdir(), 'audit-app-'));
  process.env.ENSO_SECRETARY_AUDIT_DIR = auditDir;
  process.env.ENSO_APP_DATA_DIR = appDir;
  delete process.env.ENSO_SECRETARY_AUDIT_LOCAL_ONLY;
});
afterEach(() => {
  restore('ENSO_SECRETARY_AUDIT_DIR', saved.audit);
  restore('ENSO_APP_DATA_DIR', saved.app);
  restore('ENSO_SECRETARY_AUDIT_LOCAL_ONLY', saved.local);
  rmSync(auditDir, { recursive: true, force: true });
  rmSync(appDir, { recursive: true, force: true });
});

const fakeModel = {
  id: 'test-model',
  name: 'test-model',
  api: 'openai-responses',
  provider: 'enso-audit-test',
  baseUrl: 'http://127.0.0.1:1/v1',
  reasoning: false,
  input: ['text'],
  cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  contextWindow: 100_000,
  maxTokens: 8000,
} as Model<Api>;

function reply(
  cost: number,
  stopReason: AssistantMessage['stopReason'] = 'stop'
): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: 'ok' }],
    api: 'openai-responses',
    provider: 'enso-audit-test',
    model: 'test-model',
    usage: {
      input: 100,
      output: 20,
      cacheRead: 50,
      cacheWrite: 0,
      totalTokens: 170,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
    },
    stopReason,
    ...(stopReason === 'error' ? { errorMessage: 'boom from user@corp.io' } : {}),
    timestamp: 1,
  } as AssistantMessage;
}

const request = (over: Partial<CompleteRequest> = {}): CompleteRequest => ({
  system: 'You help /Users/alice with things.',
  messages: [
    { role: 'user', content: `mail bob.k@corp.io, key sk-${'Ab3x'.repeat(8)}`, timestamp: 5 },
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: '/home/bob/x' } }],
    },
    {
      role: 'toolResult',
      toolCallId: 'c1',
      toolName: 'read',
      content: [{ type: 'text', text: 'password=hunter2hunter2' }],
      isError: false,
    },
  ],
  tools: [
    { name: 'read', description: 'reads /Users/alice files', parameters: { type: 'object' } },
  ],
  purpose: 'judge',
  maxTokens: 100,
  softCapUsd: 4,
  runId: 'run-1',
  ...over,
});

function client(call = vi.fn(async (_m: Model<Api>, _c: Context, _o?: unknown) => reply(0.0123))) {
  const complete = createModelClient({
    resolveModel: () => ({ model: fakeModel, apiKey: 'k', label: 'test/test-model' }),
    call: call as never,
  });
  return { complete, call };
}

describe('modelClient.complete', () => {
  it('发送前脱敏 system、消息、工具参数、工具结果与工具描述', async () => {
    const { complete, call } = client();
    await complete(request());
    const sent = JSON.stringify(call.mock.calls[0][1]);
    expect(sent).not.toMatch(/alice|bob\.k@corp|Ab3xAb3x|hunter2|\/home\/bob/);
    expect(sent).toContain('<email>');
    expect(sent).toContain('<api-key>');
    expect(sent).toContain('<password>');
    const ctx = call.mock.calls[0][1];
    expect(ctx.systemPrompt).toBe('You help ~ with things.');
    expect(ctx.tools?.[0].description).toBe('reads ~ files');
  });

  it('记账并返回 usage、模型、耗时与脱敏 payload 哈希；哈希忽略 timestamp、只随内容变', async () => {
    const { complete } = client();
    const a = await complete(request());
    expect(a.usage).toEqual({ input: 100, output: 20, cacheRead: 50, cacheWrite: 0, cost: 0.0123 });
    expect(a.model).toBe('test/test-model');
    expect(a.latencyMs).toBeGreaterThanOrEqual(0);
    expect(a.redactedPayloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(readLedger()).toEqual([
      expect.objectContaining({
        runId: 'run-1',
        purpose: 'judge',
        model: 'test/test-model',
        cost: 0.0123,
        inputTokens: 150,
        outputTokens: 20,
      }),
    ]);
    const msgs = request().messages.map((m) => ({ ...m, timestamp: 999 }));
    const b = await complete(request({ messages: msgs }));
    expect(b.redactedPayloadHash).toBe(a.redactedPayloadHash);
    const c = await complete(request({ system: 'other' }));
    expect(c.redactedPayloadHash).not.toBe(a.redactedPayloadHash);
  });

  it('ENSO_SECRETARY_AUDIT_LOCAL_ONLY=1 时拒绝且不调用模型', async () => {
    process.env.ENSO_SECRETARY_AUDIT_LOCAL_ONLY = '1';
    const { complete, call } = client();
    await expect(complete(request())).rejects.toBeInstanceOf(LocalOnlyRefused);
    expect(call).not.toHaveBeenCalled();
  });

  it('LOCAL_ONLY 接受 1 / true / yes（不分大小写），其他值不算', async () => {
    for (const on of ['1', 'true', 'TRUE', 'yes', ' Yes ']) {
      expect(localOnlyEnabled({ ENSO_SECRETARY_AUDIT_LOCAL_ONLY: on })).toBe(true);
    }
    for (const off of [undefined, '', '0', 'false', 'no', 'on']) {
      expect(localOnlyEnabled({ ENSO_SECRETARY_AUDIT_LOCAL_ONLY: off })).toBe(false);
    }
    process.env.ENSO_SECRETARY_AUDIT_LOCAL_ONLY = 'true';
    const { complete, call } = client();
    await expect(complete(request())).rejects.toBeInstanceOf(LocalOnlyRefused);
    expect(call).not.toHaveBeenCalled();
  });

  it('并发调用：在途预占计入检查，账本不会冲破上限，结束后预占清零', async () => {
    // maxTokens 450k × $20/M ≈ 估算 $9.0016/次；实际每次花 $9
    const call = vi.fn(
      () => new Promise<AssistantMessage>((resolve) => setTimeout(() => resolve(reply(9)), 20))
    );
    const { complete } = client(call as never);
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => complete(request({ maxTokens: 450_000, softCapUsd: 1000 })))
    );
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(4);
    expect(rejected.every((r) => r.reason instanceof BudgetExceeded)).toBe(true);
    expect(call).toHaveBeenCalledTimes(4);
    expect(totalSpent()).toBe(36);
    expect(totalSpent()).toBeLessThanOrEqual(40);
    expect(reservedSpend()).toBe(0);
  });

  it('call 直接抛出的异常：文本脱敏后再抛，保留错误名，预占释放', async () => {
    const boom = new TypeError(
      `fetch failed for 13812345678 at /Users/alice/x, key sk-${'Ab3x'.repeat(8)}`
    );
    const { complete } = client(vi.fn(async () => Promise.reject(boom)) as never);
    const error = (await complete(request()).then(
      () => null,
      (e: unknown) => e
    )) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('TypeError');
    expect(error.message).toBe('模型调用失败：fetch failed for <phone> at ~/x, key <api-key>');
    expect(String(error.stack)).not.toMatch(/13812345678|alice|Ab3xAb3x/);
    expect(reservedSpend()).toBe(0);
    expect(readLedger()).toEqual([]);
  });

  it('预算不足时在调用前抛 BudgetExceeded，不调用模型、不记账', async () => {
    recordSpend({
      runId: 'x',
      purpose: 'judge',
      model: 'm',
      cost: 3.999,
      inputTokens: 0,
      outputTokens: 0,
    });
    const { complete, call } = client();
    await expect(complete(request())).rejects.toBeInstanceOf(BudgetExceeded);
    expect(call).not.toHaveBeenCalled();
    expect(readLedger()).toHaveLength(1);
  });

  it('模型报错：已产生的费用照记，错误信息脱敏后抛出', async () => {
    const { complete } = client(vi.fn(async () => reply(0.002, 'error')));
    await expect(complete(request())).rejects.toThrow(/模型调用失败：boom from <email>/);
    expect(readLedger().map((e) => e.cost)).toEqual([0.002]);
  });

  it('openai-responses 请求补同一 runId 稳定的 prompt_cache_key', async () => {
    const { complete, call } = client();
    await complete(request());
    await complete(request());
    const onPayload = (i: number) =>
      (call.mock.calls[i][2] as { onPayload: (b: unknown) => Record<string, unknown> }).onPayload;
    const k1 = onPayload(0)({ model: 'x' }).prompt_cache_key;
    expect(k1).toMatch(/^[0-9a-f-]{36}$/);
    expect(onPayload(1)({ model: 'x' }).prompt_cache_key).toBe(k1);
    expect(onPayload(0)({ prompt_cache_key: 'keep' })).toBeUndefined();
  });

  it('openai-responses 请求为未声明 strict 的工具补 false，保留显式声明与已有 prompt_cache_key', async () => {
    const { complete, call } = client();
    await complete(request());
    const onPayload = (
      call.mock.calls[0][2] as { onPayload: (b: unknown) => Record<string, unknown> }
    ).onPayload;
    const next = onPayload({
      model: 'x',
      tools: [
        { type: 'function', name: 'strict_tool', strict: true },
        { type: 'function', name: 'plain_tool' },
      ],
    });
    expect(next.tools).toEqual([
      { type: 'function', name: 'strict_tool', strict: true },
      { type: 'function', name: 'plain_tool', strict: false },
    ]);
    expect(next.prompt_cache_key).toMatch(/^[0-9a-f-]{36}$/);
    const kept = onPayload({
      prompt_cache_key: 'keep',
      tools: [{ type: 'function', name: 'plain_tool' }],
    });
    expect(kept.prompt_cache_key).toBe('keep');
    expect(kept.tools).toEqual([{ type: 'function', name: 'plain_tool', strict: false }]);
  });
});

describe('resolveDefaultModel', () => {
  const write = (state: unknown, models?: unknown[]) => {
    writeFileSync(join(appDir, 'settings.json'), JSON.stringify({ 'enso-settings': { state } }));
    if (models)
      writeFileSync(
        join(appDir, 'models-dev-cache.json'),
        JSON.stringify({ schemaVersion: 1, source: 'x', fetchedAt: 1, models })
      );
  };
  const devModel = {
    id: 'claude-x',
    provider: 'p',
    name: 'X',
    contextWindow: 200000,
    maxTokens: 64000,
    reasoning: true,
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  };
  const provider = {
    id: 'p1',
    name: 'relay',
    api: 'openai-responses',
    baseUrl: 'http://relay.acme-intra.net/v1',
    apiKey: 'secret-key',
    enabled: true,
  };

  it('按 defaultModel 找服务商与 models.dev 单价，凭据不进 label', () => {
    write({ defaultModel: { providerId: 'p1', modelId: 'max/claude-x' }, providers: [provider] }, [
      devModel,
    ]);
    const r = resolveDefaultModel();
    expect(r.label).toBe('relay/max/claude-x');
    expect(r.apiKey).toBe('secret-key');
    expect(r.model).toMatchObject({
      id: 'max/claude-x',
      api: 'openai-responses',
      reasoning: true,
      contextWindow: 200000,
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    });
    expect(JSON.stringify(r.model)).not.toContain('secret-key');
  });

  it.each([
    ['没有 settings.json', null],
    ['没有默认模型', { providers: [provider] }],
    [
      'OAuth 服务商',
      {
        defaultModel: { providerId: 'p1', modelId: 'max/claude-x' },
        providers: [{ ...provider, apiKey: '', oauthAccountKey: 'a' }],
      },
    ],
    [
      '没有 apiKey',
      {
        defaultModel: { providerId: 'p1', modelId: 'max/claude-x' },
        providers: [{ ...provider, apiKey: '' }],
      },
    ],
    [
      '不支持的协议',
      {
        defaultModel: { providerId: 'p1', modelId: 'max/claude-x' },
        providers: [{ ...provider, api: 'cursor-sdk' }],
      },
    ],
    [
      '没有单价',
      { defaultModel: { providerId: 'p1', modelId: 'unknown-model' }, providers: [provider] },
    ],
  ])('%s → ModelConfigError', (_name, state) => {
    if (state) write(state, [devModel]);
    expect(() => resolveDefaultModel()).toThrow(ModelConfigError);
  });

  it('错误信息不含 apiKey', () => {
    write({ defaultModel: { providerId: 'p1', modelId: 'unknown-model' }, providers: [provider] }, [
      devModel,
    ]);
    let message = '';
    try {
      resolveDefaultModel();
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('unknown-model');
    expect(message).not.toContain('secret-key');
    expect(message).not.toContain('acme-intra');
  });
});
