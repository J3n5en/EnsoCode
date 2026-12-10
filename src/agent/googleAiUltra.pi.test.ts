import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * Google AI Ultra 订阅通道（pi 1.9 的 google-ai-ultra provider）。
 * EnsoCode 不自己实现这个 provider，也不复刻它的 OAuth client：pi-coding-agent 的
 * ModelRuntime.create 会用 pi 自己的 client 注册它，我们只消费。这里把这两件事钉成契约：
 * provider 在、模型在、请求头是 pi 的形态且不带任何 EnsoCode 标识。
 */
const root = mkdtempSync(path.join(tmpdir(), 'enso-google-ultra-'));
const authPath = path.join(root, 'auth.json');

afterAll(() => rmSync(root, { recursive: true, force: true }));

const createRuntime = () =>
  ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });

const user = (text: string): UserMessage => ({
  role: 'user',
  content: [{ type: 'text', text }],
  timestamp: 1,
});

describe('google-ai-ultra 订阅通道', () => {
  it('运行时自带这个 provider 与计划内模型，指向公开 Gemini 端点', async () => {
    const runtime = await createRuntime();
    const provider = runtime.getProvider('google-ai-ultra');
    expect(provider).toBeDefined();
    expect(provider?.baseUrl).toBe('https://generativelanguage.googleapis.com/v1beta');
    // 订阅登录（OAuth），不是 API Key
    expect(provider?.auth.oauth?.isSubscription).toBe(true);
    const ids = runtime.getModels('google-ai-ultra').map((model) => model.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        'gemini-4-hydrogen',
        'gemini-4-neon',
        'gemini-4-carbon',
        'gemini-3.5-flash-lite',
      ])
    );
  });

  it('请求头是 pi 的形态，没有任何 EnsoCode 标识', async () => {
    writeFileSync(
      authPath,
      JSON.stringify({
        'google-ai-ultra': {
          type: 'oauth',
          access: 'test-access-token',
          refresh: 'test-refresh-token',
          expires: Date.now() + 3_600_000,
        },
      })
    );
    const runtime = await createRuntime();
    const model = runtime.getModel('google-ai-ultra', 'gemini-4-neon');
    if (!model) throw new Error('missing google-ai-ultra model');

    const sent: Headers[] = [];
    const stream = runtime.streamSimple(
      model,
      { messages: [user('hi')] },
      {
        fetch: async (_url, init) => {
          sent.push(new Headers(init?.headers));
          // 只看发出的请求头；响应直接判失败，避免测试依赖真实 Google
          return new Response(JSON.stringify({ error: { message: 'test stop' } }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        },
      }
    );
    const result: AssistantMessage = await stream.result();
    expect(result.stopReason).toBe('error');

    expect(sent.length).toBeGreaterThan(0);
    const headers = sent[0];
    const userAgent = headers.get('user-agent') ?? '';
    // 与 pi 自己发出的一致：pi/<版本> (<平台>; <运行时>; <架构>)
    expect(userAgent).toMatch(/^pi\/\d+\.\d+\.\d+ \(.+/);
    expect(headers.get('authorization')).toBe('Bearer test-access-token');
    expect(headers.get('accept')).toBe('text/event-stream');
    for (const [name, value] of headers.entries()) {
      expect(`${name}: ${value}`).not.toMatch(/enso/i);
    }
  });
});
