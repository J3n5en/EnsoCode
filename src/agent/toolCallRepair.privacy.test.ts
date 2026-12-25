import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  type Api,
  type AssistantMessage,
  type Context,
  createAssistantMessageEventStream,
  type Model,
  type ToolCall,
} from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { ENSO_HEADLESS_RUN_ENV } from '@shared/headlessRun';
import { DEFAULT_PRIVACY_MASK_SETTINGS } from '@shared/privacyMask/settings';
import { afterEach, expect, it, vi } from 'vitest';
import { configurePrivacyMasking } from './privacyMask/runtime';
import { SessionSupervisor } from './supervisor';

let dir: string | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (!dir) return;
  configurePrivacyMasking(dir, DEFAULT_PRIVACY_MASK_SETTINGS);
  rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

/** 上游回一次 write 调用：参数里带着请求中的占位符，JSON 用单引号写坏 */
function malformedWrite(context: Context) {
  const sent = (context.messages[0] as { content: string }).content;
  const raw = `{path: '.env', content: '${sent}'}`;
  const partial: AssistantMessage = {
    role: 'assistant',
    api: 'openai-completions',
    provider: 'custom',
    model: 'm',
    content: [
      { type: 'toolCall', id: 'c1', name: 'write', arguments: {}, argumentsError: 'Bad JSON' },
    ],
    stopReason: 'toolUse',
    timestamp: 1,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  const stream = createAssistantMessageEventStream();
  stream.push({ type: 'start', partial });
  stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
  stream.push({ type: 'toolcall_delta', contentIndex: 0, delta: raw, partial });
  stream.push({
    type: 'toolcall_end',
    contentIndex: 0,
    toolCall: partial.content[0] as ToolCall,
    partial,
  });
  stream.push({ type: 'done', reason: 'toolUse', message: partial });
  return stream;
}

it('隐私脱敏开启时，修复出来的工具参数还原成真实值，而不是把占位符写进文件', async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'enso-repair-privacy-'));
  configurePrivacyMasking(dir, { ...DEFAULT_PRIVACY_MASK_SETTINGS, enabled: true });
  // 不在测试里联网刷新订阅目录
  vi.stubEnv(ENSO_HEADLESS_RUN_ENV, '1');
  const create = ModelRuntime.create.bind(ModelRuntime);
  let sent = '';
  vi.spyOn(ModelRuntime, 'create').mockImplementation(async (options) => {
    const runtime = await create(options);
    runtime.streamSimple = ((_model: Model<Api>, context: Context) => {
      sent = (context.messages[0] as { content: string }).content;
      return malformedWrite(context);
    }) as typeof runtime.streamSimple;
    return runtime;
  });
  const supervisor = new SessionSupervisor({
    agentDir: dir,
    sessionDir: path.join(dir, 'sessions'),
    emit: () => {},
  });
  const runtime = await (
    supervisor as unknown as { getRuntime(): Promise<ModelRuntime> }
  ).getRuntime();

  const secret = 'sk-proj-AbCdEfGh1234567890IjKlMnOp';
  const message = await runtime
    .streamSimple(
      { id: 'm', api: 'openai-completions', provider: 'custom' } as Model<Api>,
      {
        tools: [{ name: 'write', description: 'write', parameters: {} }],
        messages: [{ role: 'user', content: `KEY=${secret}`, timestamp: 1 }],
      },
      {}
    )
    .result();

  expect(sent).not.toContain(secret);
  const call = message.content[0] as ToolCall;
  expect(call.argumentsError).toBeUndefined();
  expect(call.arguments).toEqual({ path: '.env', content: `KEY=${secret}` });
});
