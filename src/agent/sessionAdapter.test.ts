import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AssistantMessage, TranscriptContext } from '@earendil-works/pi-ai';
import { getModel } from '@earendil-works/pi-ai/compat';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import {
  createAgentSession,
  DefaultResourceLoader,
  type InlineExtension,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFERRED_CONTINUE_NUDGE } from './deferredContinue';
import {
  abortedReplyEntryId,
  batchSteering,
  buildSessionDisplayMessages,
  CRASH_INTERRUPTED_TOOL_RESULT,
  continueSessionActivity,
  deferredContinueExtension,
  editLatestAssistantForRetry,
  editUnfinishedAssistantForResume,
  hasQueuedSteeringMessages,
  INTERRUPTED_TOOL_RESULT,
  markRestartResumedReply,
  STEER_SKIPPED_TOOL_REASON,
  settleInterruptedToolCalls,
  silentTurnRecoveryExtension,
  steerActiveSession,
  steerDetachable,
  steerSkipToolsExtension,
  withdrawFollowUps,
} from './sessionAdapter';
import { POST_TOOL_EMPTY_NUDGE, SILENT_TURN_NUDGE } from './silentTurn';

type ReplyPlan = {
  content: AssistantMessage['content'];
  stopReason?: AssistantMessage['stopReason'];
  errorMessage?: string;
};

const model = getModel('openai', 'gpt-4o-mini');
if (!model) throw new Error('Test model is not available in the bundled Pi catalog.');

const testTool: ToolDefinition = {
  name: 'adapter_test_tool',
  label: 'Adapter test tool',
  description: 'A side-effect-free tool used by the session adapter test.',
  parameters: Type.Object({}),
  execute: async () => ({ content: [{ type: 'text', text: 'tool finished' }], details: undefined }),
};

function assistant(providerModel: typeof model, plan: ReplyPlan): AssistantMessage {
  return {
    role: 'assistant',
    content: plan.content,
    api: providerModel.api,
    provider: providerModel.provider,
    model: providerModel.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: plan.stopReason ?? 'stop',
    ...(plan.errorMessage ? { errorMessage: plan.errorMessage } : {}),
    timestamp: Date.now(),
  };
}

function textOf(message: unknown): string {
  if (!message || typeof message !== 'object' || !('content' in message)) return '';
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .flatMap((part) =>
      typeof part === 'object' &&
      part !== null &&
      'type' in part &&
      part.type === 'text' &&
      'text' in part &&
      typeof part.text === 'string'
        ? [part.text]
        : []
    )
    .join('');
}

function contextText(context: TranscriptContext): string {
  return context.messages.map((message) => textOf(message)).join('\n');
}

type Harness = {
  session: Awaited<ReturnType<typeof createAgentSession>>['session'];
  manager: SessionManager;
  requests: TranscriptContext[];
  recoveryKinds: string[];
  streamStarted: Promise<void>;
  cleanup: () => void;
};

async function createHarness(
  plans: Array<ReplyPlan | 'wait-for-abort'>,
  options: { seedError?: boolean; extensions?: InlineExtension[]; tools?: ToolDefinition[] } = {}
): Promise<Harness> {
  const root = mkdtempSync(path.join(tmpdir(), 'enso-session-adapter-'));
  const cwd = path.join(root, 'workspace');
  const agentDir = path.join(root, 'agent');
  const sessionDir = path.join(root, 'sessions');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });

  const runtime = await ModelRuntime.create({
    authPath: path.join(agentDir, 'auth.json'),
    modelsPath: path.join(agentDir, 'models.json'),
    refreshOnCreate: false,
  });
  vi.spyOn(runtime, 'hasConfiguredAuth').mockReturnValue(true);
  const manager = SessionManager.create(cwd, sessionDir);
  if (options.seedError) {
    manager.appendMessage({
      role: 'user',
      content: [{ type: 'text', text: 'Please retry this request.' }],
      timestamp: Date.now(),
    });
    manager.appendMessage(
      assistant(model, {
        content: [{ type: 'text', text: 'old provider error response' }],
        stopReason: 'error',
        errorMessage: 'HTTP 400 invalid request',
      })
    );
  }

  const requests: TranscriptContext[] = [];
  const recoveryKinds: string[] = [];
  const streamStarted = Promise.withResolvers<void>();
  vi.spyOn(runtime, 'streamSimple').mockImplementation((requestModel, context, streamOptions) => {
    requests.push(context as TranscriptContext);
    const stream = createAssistantMessageEventStream();
    const plan = plans.shift();
    if (plan === 'wait-for-abort') {
      const emitAborted = () => {
        stream.push({
          type: 'error',
          reason: 'aborted',
          error: assistant(requestModel as typeof model, {
            content: [],
            stopReason: 'aborted',
          }),
        });
      };
      streamOptions?.signal?.addEventListener('abort', emitAborted, { once: true });
      streamStarted.resolve();
    } else {
      const message = assistant(
        requestModel as typeof model,
        plan ?? {
          content: [],
          stopReason: 'error',
          errorMessage: 'Unexpected provider request in adapter test.',
        }
      );
      if (message.stopReason === 'error' || message.stopReason === 'aborted') {
        stream.push({ type: 'error', reason: message.stopReason, error: message });
      } else if (message.stopReason !== 'pending') {
        stream.push({ type: 'done', reason: message.stopReason, message });
      } else {
        throw new Error('Test replies must be finalized');
      }
      streamStarted.resolve();
    }
    return stream;
  });

  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: 'Stable adapter test system prompt.',
    extensionFactories: [
      silentTurnRecoveryExtension((kind) => recoveryKinds.push(kind)),
      ...(options.extensions ?? []),
    ],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime: runtime,
    model,
    thinkingLevel: 'off',
    resourceLoader,
    sessionManager: manager,
    settingsManager: SettingsManager.inMemory({
      retry: { enabled: false },
      compaction: { enabled: false },
    }),
    noTools: 'builtin',
    customTools: options.tools ?? [testTool],
  });

  return {
    session,
    manager,
    requests,
    recoveryKinds,
    streamStarted: streamStarted.promise,
    cleanup: () => {
      session.dispose();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const activeHarnesses: Harness[] = [];
afterEach(() => {
  for (const harness of activeHarnesses.splice(0)) harness.cleanup();
});

async function harness(
  plans: Array<ReplyPlan | 'wait-for-abort'>,
  options?: { seedError?: boolean; extensions?: InlineExtension[]; tools?: ToolDefinition[] }
): Promise<Harness> {
  const current = await createHarness(plans, options);
  activeHarnesses.push(current);
  return current;
}

describe('Pi session adapter integration', () => {
  it('guarded steer defers without starting an idle activity or persisting user input', async () => {
    const current = await harness([]);
    await expect(
      steerActiveSession(current.session, 'late supplement', undefined, () => {})
    ).resolves.toBe('deferred');
    expect(current.requests).toEqual([]);
    expect(current.session.getSteeringMessages()).toEqual([]);
    expect(current.manager.getBranch().filter((entry) => entry.type === 'message')).toEqual([]);
  });

  it('guarded steer rechecks activity after an async input hook without leaving queued input', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const current = await harness(['wait-for-abort'], {
      extensions: [
        {
          name: 'delayed-input',
          factory: (pi) => {
            pi.on('input', async (event) => {
              if (event.text === 'late supplement') {
                entered.resolve();
                await release.promise;
              }
              return { action: 'continue' };
            });
          },
        },
      ],
    });
    const original = current.session.prompt('original');
    await current.streamStarted;
    const supplement = steerActiveSession(current.session, 'late supplement', undefined, () => {});
    const rejected = expect(supplement).resolves.toBe('deferred');
    await entered.promise;
    await current.session.abort();
    await original;
    release.resolve();
    await rejected;
    expect(current.requests).toHaveLength(1);
    expect(current.session.getSteeringMessages()).toEqual([]);
    expect(
      current.manager
        .getBranch()
        .filter((entry) => entry.type === 'message' && entry.message.role === 'user')
        .map((entry) => entry.type === 'message' && textOf(entry.message))
    ).toEqual(['original']);
  });

  it('guarded queued input can be detached at settle without removing ordinary or custom steering', async () => {
    const current = await harness(['wait-for-abort']);
    const original = current.session.prompt('original');
    await current.streamStarted;
    await current.session.steer('ordinary');
    current.session.agent.steer({
      role: 'custom',
      customType: 'test',
      content: 'extension',
      display: false,
      timestamp: Date.now(),
    });
    let detach: (() => boolean) | undefined;
    expect(
      await steerActiveSession(current.session, 'guarded', undefined, (remove) => {
        detach = remove;
      })
    ).toBe('queued');
    const unsubscribe = current.session.subscribe((event) => {
      if (event.type === 'agent_settled') expect(detach?.()).toBe(true);
    });
    await current.session.abort();
    await original;
    expect(current.session.getSteeringMessages()).toEqual(['ordinary']);
    expect(detach?.()).toBe(false);
    unsubscribe();
    await current.session.prompt('next');
    expect(current.requests.some((context) => contextText(context).includes('guarded'))).toBe(
      false
    );
    expect(current.requests.some((context) => contextText(context).includes('ordinary'))).toBe(
      true
    );
    expect(current.requests.some((context) => contextText(context).includes('extension'))).toBe(
      true
    );
  });

  it('guarded input in the active settlement boundary is consumed once and is no longer detachable', async () => {
    let injected = false;
    let detach: (() => boolean) | undefined;
    const current = await harness(
      [
        { content: [{ type: 'text', text: 'first reply' }] },
        { content: [{ type: 'text', text: 'combined reply' }] },
      ],
      {
        extensions: [
          {
            name: 'boundary-input',
            factory: (pi) => {
              pi.on('agent_before_settle', async () => {
                if (injected) return;
                injected = true;
                expect(
                  await steerActiveSession(current.session, 'supplement', undefined, (remove) => {
                    detach = remove;
                  })
                ).toBe('queued');
              });
            },
          },
        ],
      }
    );
    await current.session.prompt('original');
    expect(current.requests).toHaveLength(2);
    expect(current.session.getSteeringMessages()).toEqual([]);
    expect(detach?.()).toBe(false);
    expect(
      current.manager
        .getBranch()
        .filter((entry) => entry.type === 'message' && entry.message.role === 'user')
        .map((entry) => entry.type === 'message' && textOf(entry.message))
    ).toEqual(['original', 'supplement']);
  });

  it('普通插话在模型取用前可撤回：不进上下文、不留标签，取用后不可再撤', async () => {
    const current = await harness(['wait-for-abort', { content: [{ type: 'text', text: 'ok' }] }]);
    const original = current.session.prompt('original');
    await current.streamStarted;
    await current.session.steer('ordinary');
    let detach: (() => boolean) | undefined;
    expect(
      await steerDetachable(current.session, 'withdrawn', undefined, (remove) => {
        detach = remove;
      })
    ).toBe('queued');
    expect(current.session.getSteeringMessages()).toEqual(['ordinary', 'withdrawn']);
    expect(detach?.()).toBe(true);
    expect(detach?.()).toBe(false);
    expect(current.session.getSteeringMessages()).toEqual(['ordinary']);
    await current.session.abort();
    await original;
    await current.session.prompt('next');
    expect(current.requests.some((context) => contextText(context).includes('withdrawn'))).toBe(
      false
    );
  });

  it('pi 的 abort 不清排进活轮的 followUp；withdrawFollowUps 撤出它、发 queue_update，插话不动', async () => {
    const current = await harness([
      'wait-for-abort',
      { content: [{ type: 'text', text: 'ok' }] },
      { content: [{ type: 'text', text: 'ok' }] },
    ]);
    const original = current.session.prompt('original');
    await current.streamStarted;
    let disposition: string | undefined;
    await current.session.prompt('queued', {
      streamingBehavior: 'followUp',
      preflightResult: (value) => {
        disposition = value;
      },
    });
    await current.session.steer('ordinary');
    expect(disposition).toBe('queued');
    await current.session.abort();
    await original;
    expect(current.session.getFollowUpMessages()).toEqual(['queued']);

    const updates: unknown[] = [];
    const unsubscribe = current.session.subscribe((event) => {
      if (event.type === 'queue_update') updates.push(event.followUp);
    });
    expect(withdrawFollowUps(current.session)).toEqual(['queued']);
    unsubscribe();
    expect(updates).toEqual([[]]);
    expect(current.session.getFollowUpMessages()).toEqual([]);
    expect(current.session.getSteeringMessages()).toEqual(['ordinary']);
    expect(withdrawFollowUps(current.session)).toEqual([]);

    await current.session.prompt('next');
    const sent = current.requests.slice(1).map(contextText).join('\n');
    expect(sent).not.toContain('queued');
    expect(sent).toContain('ordinary');
  });

  it('批量插话：同一边界内排队的多条插话一次送达同一请求', async () => {
    const toolGate = Promise.withResolvers<void>();
    const toolEntered = Promise.withResolvers<void>();
    const gatedTool: ToolDefinition = {
      ...testTool,
      execute: async () => {
        toolEntered.resolve();
        await toolGate.promise;
        return { content: [{ type: 'text', text: 'tool finished' }], details: undefined };
      },
    };
    const current = await harness(
      [
        { content: [{ type: 'toolCall', id: 'call-1', name: 'adapter_test_tool', arguments: {} }] },
        { content: [{ type: 'text', text: 'combined reply' }] },
      ],
      { tools: [gatedTool] }
    );
    batchSteering(current.session);
    const original = current.session.prompt('original');
    await toolEntered.promise;
    await current.session.steer('first supplement');
    await current.session.steer('second supplement');
    toolGate.resolve();
    await original;
    expect(current.requests).toHaveLength(2);
    const second = contextText(current.requests[1]!);
    expect(second).toContain('first supplement');
    expect(second).toContain('second supplement');
  });

  it('空回复走 canonical context edit + 临时 context nudge，且不改原用户历史、system 或 tools', async () => {
    const current = await harness([
      { content: [] },
      { content: [{ type: 'text', text: 'Recovered answer.' }] },
    ]);
    const originalSystem = current.session.systemPrompt;

    const settled = vi.fn();
    current.session.subscribe((event) => {
      if (event.type === 'agent_settled') settled();
    });
    await current.session.prompt('Please do the work.');
    expect(settled).toHaveBeenCalledTimes(1);
    expect(current.session.isStreaming).toBe(false);

    expect(current.requests).toHaveLength(2);
    expect(current.recoveryKinds).toEqual(['empty']);
    expect(contextText(current.requests[0]!)).not.toContain(SILENT_TURN_NUDGE);
    expect(contextText(current.requests[1]!)).toContain(SILENT_TURN_NUDGE);
    const firstToolDeclarations = current.requests[0]!.messages.flatMap((message) =>
      message.role === 'system' ? (message.toolsAdded ?? []) : []
    );
    const recoveryToolDeclarations = current.requests[1]!.messages.flatMap((message) =>
      message.role === 'system' ? (message.toolsAdded ?? []) : []
    );
    expect(recoveryToolDeclarations).toEqual(firstToolDeclarations);
    expect(current.session.systemPrompt).toBe(originalSystem);
    expect(current.session.getActiveToolNames()).toContain('adapter_test_tool');

    const branch = current.manager.getBranch();
    const userEntry = branch.find(
      (entry) => entry.type === 'message' && entry.message.role === 'user'
    );
    expect(userEntry?.type === 'message' ? textOf(userEntry.message) : '').toBe(
      'Please do the work.'
    );
    expect(branch.some((entry) => entry.type === 'custom_message')).toBe(false);
    expect(
      contextText({ messages: current.manager.buildSessionContext().messages } as TranscriptContext)
    ).not.toContain(SILENT_TURN_NUDGE);
    expect(
      branch.some((entry) => entry.type === 'context_edit' && entry.replacement === null)
    ).toBe(true);
  });

  it('同一用户轮最多恢复一次，下一轮可重新恢复', async () => {
    const current = await harness([
      { content: [] },
      { content: [] },
      { content: [] },
      { content: [{ type: 'text', text: 'Second recovered answer.' }] },
    ]);

    await current.session.prompt('First request.');
    expect(current.requests).toHaveLength(2);
    expect(current.recoveryKinds).toEqual(['empty']);

    await current.session.prompt('Second request.');

    expect(current.requests).toHaveLength(4);
    expect(current.recoveryKinds).toEqual(['empty', 'empty']);
    expect(contextText(current.requests[1]!)).toContain(SILENT_TURN_NUDGE);
    expect(contextText(current.requests[3]!)).toContain(SILENT_TURN_NUDGE);
  });

  it('工具后的第二次空回复不再自动续跑，post-tool nudge 只出现在恢复请求', async () => {
    const current = await harness([
      {
        content: [{ type: 'toolCall', id: 'call-1', name: 'adapter_test_tool', arguments: {} }],
        stopReason: 'toolUse',
      },
      { content: [] },
      { content: [] },
    ]);

    await current.session.prompt('Use the tool and report the result.');

    expect(current.requests).toHaveLength(3);
    expect(current.recoveryKinds).toEqual(['post-tool']);
    expect(contextText(current.requests[2]!)).toContain(POST_TOOL_EMPTY_NUDGE);
    expect(contextText(current.requests[2]!)).not.toContain(SILENT_TURN_NUDGE);
    expect(
      contextText({ messages: current.manager.buildSessionContext().messages } as TranscriptContext)
    ).not.toContain(POST_TOOL_EMPTY_NUDGE);
  });

  it('工具后空收尾但已有用户插话（含纯图片插话）接管时，不注入 POST_TOOL_EMPTY_NUDGE 且保留插话附件', async () => {
    const png1x1 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const postToolStreamEntered = Promise.withResolvers<void>();
    const releasePostToolEmpty = Promise.withResolvers<void>();
    const current = await harness([
      {
        content: [{ type: 'toolCall', id: 'call-1', name: 'adapter_test_tool', arguments: {} }],
        stopReason: 'toolUse',
      },
      { content: [{ type: 'text', text: 'Saw the steered image.' }] },
    ]);

    const origStream = current.session.agent.streamFunction;
    let callCount = 0;
    current.session.agent.streamFunction = ((...args: unknown[]) => {
      callCount += 1;
      if (callCount === 2) {
        const stream = createAssistantMessageEventStream();
        void (async () => {
          postToolStreamEntered.resolve();
          await releasePostToolEmpty.promise;
          stream.push({
            type: 'done',
            reason: 'stop',
            message: assistant(model, { content: [] }),
          });
        })();
        return stream;
      }
      return (origStream as (...a: unknown[]) => unknown).apply(current.session.agent, args);
    }) as typeof current.session.agent.streamFunction;

    const run = current.session.prompt('这个也改改');
    await postToolStreamEntered.promise;
    await current.session.steer('', [{ type: 'image', mimeType: 'image/png', data: png1x1 }]);
    releasePostToolEmpty.resolve();
    await run;

    expect(current.recoveryKinds).toEqual([]);
    const steeredReq = current.requests.at(-1)!;
    expect(contextText(steeredReq)).not.toContain(POST_TOOL_EMPTY_NUDGE);
    expect(contextText(steeredReq)).not.toContain(SILENT_TURN_NUDGE);
    const lastMsg = steeredReq.messages.at(-1);
    expect(lastMsg?.role).toBe('user');
    expect(lastMsg && Array.isArray(lastMsg.content) ? lastMsg.content : []).toContainEqual(
      expect.objectContaining({
        type: 'image',
        mimeType: 'image/png',
      })
    );
  });

  it('POST_TOOL_EMPTY_NUDGE 被真实插话抑制后，本轮恢复配额仍保留给后续真正空回复', async () => {
    const png1x1 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const postToolStreamEntered = Promise.withResolvers<void>();
    const releasePostToolEmpty = Promise.withResolvers<void>();
    const current = await harness([
      {
        content: [{ type: 'toolCall', id: 'call-1', name: 'adapter_test_tool', arguments: {} }],
        stopReason: 'toolUse',
      },
      { content: [] },
      { content: [{ type: 'text', text: 'Recovered after steered empty reply.' }] },
    ]);

    const origStream = current.session.agent.streamFunction;
    let callCount = 0;
    current.session.agent.streamFunction = ((...args: unknown[]) => {
      callCount += 1;
      if (callCount === 2) {
        const stream = createAssistantMessageEventStream();
        void (async () => {
          postToolStreamEntered.resolve();
          await releasePostToolEmpty.promise;
          stream.push({
            type: 'done',
            reason: 'stop',
            message: assistant(model, { content: [] }),
          });
        })();
        return stream;
      }
      return (origStream as (...a: unknown[]) => unknown).apply(current.session.agent, args);
    }) as typeof current.session.agent.streamFunction;

    const run = current.session.prompt('先查一下');
    await postToolStreamEntered.promise;
    await current.session.steer('', [{ type: 'image', mimeType: 'image/png', data: png1x1 }]);
    releasePostToolEmpty.resolve();
    await run;

    // 第一次 post-tool 空回复被插话接管未消费配额；插话后的真正空回复成功消费 1 次 empty 恢复配额
    expect(current.recoveryKinds).toEqual(['empty']);
    expect(contextText(current.requests[1]!)).not.toContain(POST_TOOL_EMPTY_NUDGE);
    expect(contextText(current.requests[2]!)).toContain(SILENT_TURN_NUDGE);
  });

  it('恢复提示已送达模型后在恢复工具轮中收到用户插话时，清除残留 nudge 且不重复归还恢复配额', async () => {
    let sessionRef: Harness['session'] | undefined;
    let toolRuns = 0;
    const steeringTool: ToolDefinition = {
      name: 'adapter_test_tool',
      label: 'Adapter test tool',
      description: 'Steers during the second invocation inside a recovery turn.',
      parameters: Type.Object({}),
      execute: async () => {
        toolRuns += 1;
        if (toolRuns === 2) {
          await sessionRef?.steer('换个思路');
        }
        return { content: [{ type: 'text', text: `tool run ${toolRuns}` }], details: undefined };
      },
    };

    const current = await harness(
      [
        // 1. 首轮调工具
        {
          content: [{ type: 'toolCall', id: 'call-1', name: 'adapter_test_tool', arguments: {} }],
          stopReason: 'toolUse',
        },
        // 2. 工具后空回复 -> 真正送达 POST_TOOL_EMPTY_NUDGE（已消费本轮恢复配额）
        { content: [] },
        // 3. 恢复轮再次调工具（工具执行期间用户插话「换个思路」）
        {
          content: [{ type: 'toolCall', id: 'call-2', name: 'adapter_test_tool', arguments: {} }],
          stopReason: 'toolUse',
        },
        // 4. 响应插话时再次空回复 -> 配额已用尽，不得触发第二次恢复
        { content: [] },
        // 若错误归还了配额，此处会被第 5 次请求消费
        { content: [{ type: 'text', text: 'unexpected second recovery' }] },
      ],
      { tools: [steeringTool] }
    );
    sessionRef = current.session;

    await current.session.prompt('请处理');

    expect(current.recoveryKinds).toEqual(['post-tool']);
    expect(current.requests).toHaveLength(4);
    // 第 3 次请求是恢复请求，含 POST_TOOL_EMPTY_NUDGE
    expect(contextText(current.requests[2]!)).toContain(POST_TOOL_EMPTY_NUDGE);
    // 第 4 次请求是用户插话「换个思路」，不得再附着残留的 POST_TOOL_EMPTY_NUDGE
    const steeredReqText = contextText(current.requests[3]!);
    expect(steeredReqText).toContain('换个思路');
    expect(steeredReqText).not.toContain(POST_TOOL_EMPTY_NUDGE);
  });

  it('agent abort 不触发自动恢复', async () => {
    const current = await harness(['wait-for-abort']);
    const run = current.session.prompt('Cancel this request.');
    await current.streamStarted;
    await current.session.abort();
    await run;

    expect(current.requests).toHaveLength(1);
    expect(current.recoveryKinds).toEqual([]);
  });

  it.each(['empty', 'system', 'assistant'] as const)(
    '无消息继续拒绝%s上下文，不请求provider或触发结算',
    async (shape) => {
      const current = await harness([{ content: [{ type: 'text', text: 'not requested' }] }]);
      current.session.agent.state.messages =
        shape === 'empty'
          ? []
          : shape === 'system'
            ? [{ role: 'system', content: 'only system', timestamp: Date.now() }]
            : [assistant(model, { content: [{ type: 'text', text: 'already finished' }] })];
      let settled = 0;
      current.session.subscribe((event) => {
        if (event.type === 'agent_settled') settled++;
      });
      await expect(continueSessionActivity(current.session)).rejects.toThrow();
      expect(current.requests).toHaveLength(0);
      expect(settled).toBe(0);
      expect(current.session.isIdle).toBe(true);
    }
  );

  it.each(['error', 'aborted'] as const)(
    '审查回归：附群背景的新 prompt 应与断点 retry 一样移除未完成的 %s assistant',
    async (stopReason) => {
      const current = await harness([{ content: [{ type: 'text', text: 'Retry succeeded.' }] }]);
      const control = await harness([{ content: [{ type: 'text', text: 'Retry succeeded.' }] }]);
      for (const h of [current, control]) {
        h.manager.appendMessage({
          role: 'user',
          content: 'Please retry this request.',
          timestamp: Date.now(),
        });
        h.manager.appendMessage(
          assistant(model, {
            content: [
              { type: 'toolCall', id: 'unfinished', name: 'adapter_test_tool', arguments: {} },
            ],
            stopReason,
          })
        );
        h.session.refreshContext();
      }
      expect(editLatestAssistantForRetry(control.session)).toBe(true);
      await continueSessionActivity(control.session);
      expect(control.requests[0]!.messages.some((message) => message.role === 'assistant')).toBe(
        false
      );
      // 续跑入口：worker 收到 resume prompt 时先做这一步（supervisor promptFresh），再照常 prompt
      expect(editUnfinishedAssistantForResume(current.session)).toBe(true);
      await current.session.prompt(
        '<delegation-retry id="review">Continue from where you stopped.</delegation-retry>\n<group-context>\n用户补充\n</group-context>'
      );
      expect(current.requests).toHaveLength(1);
      expect(contextText(current.requests[0]!)).toContain('Please retry this request.');
      expect(
        current.requests[0]!.messages.some(
          (message) =>
            message.role === 'assistant' &&
            Array.isArray(message.content) &&
            message.content.some((part) => part.type === 'toolCall' && part.id === 'unfinished')
        )
      ).toBe(false);
    }
  );

  /** 被 abort 前一直挂起的工具：计执行次数，中断时按工具失败返回 */
  function countedTool(mode: 'finish' | 'until-abort') {
    const state = { runs: 0, started: Promise.withResolvers<void>() };
    const tool: ToolDefinition = {
      ...testTool,
      execute: async (_id, _params, signal) => {
        state.runs++;
        state.started.resolve();
        if (mode === 'until-abort')
          await new Promise<void>((resolve) => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        if (signal?.aborted) throw new Error('Operation aborted');
        return { content: [{ type: 'text', text: 'tool finished' }], details: undefined };
      },
    };
    return { state, tool };
  }
  const toolCall = (id: string): ReplyPlan => ({
    content: [{ type: 'toolCall', id, name: 'adapter_test_tool', arguments: {} }],
    stopReason: 'toolUse',
  });
  const shape = (context: TranscriptContext) =>
    context.messages
      .filter((message) => message.role !== 'system')
      .map((message) =>
        message.role === 'assistant'
          ? `assistant:${message.stopReason}:${message.content.flatMap((part) => (part.type === 'toolCall' ? [part.id] : [])).join(',')}`
          : message.role === 'toolResult'
            ? `toolResult:${message.toolCallId}`
            : message.role
      );

  it.each(['error', 'aborted'] as const)(
    '执行次数：工具已执行、本轮随后 %s 中断，带新消息续跑与断点 retry 一致，工具只执行一次、不丢步',
    async (reason) => {
      const run = async (resume: boolean) => {
        const counted = countedTool(reason === 'aborted' ? 'until-abort' : 'finish');
        const h = await harness(
          [
            toolCall('call-1'),
            reason === 'error'
              ? { content: [], stopReason: 'error', errorMessage: '503 upstream unavailable' }
              : { content: [], stopReason: 'aborted' },
            { content: [{ type: 'text', text: 'Resumed and done.' }] },
          ],
          { tools: [counted.tool] }
        );
        const first = h.session.prompt('Use the tool, then report.');
        if (reason === 'aborted') {
          await counted.state.started.promise;
          await h.session.abort();
        }
        await first;
        expect(counted.state.runs).toBe(1);
        const before = h.requests.length;
        if (resume) {
          expect(editUnfinishedAssistantForResume(h.session)).toBe(true);
          await h.session.prompt(
            '<delegation-retry id="d">Continue from where you stopped.</delegation-retry>'
          );
        } else {
          expect(editLatestAssistantForRetry(h.session)).toBe(true);
          await continueSessionActivity(h.session);
        }
        const request = h.requests.at(-1)!;
        expect(h.requests).toHaveLength(before + 1);
        expect(counted.state.runs).toBe(1);
        return { shape: shape(request), last: h.session.agent.state.messages.at(-1) };
      };
      const resumed = await run(true);
      const retried = await run(false);
      expect(retried.shape).toEqual(['user', 'assistant:toolUse:call-1', 'toolResult:call-1']);
      // 续跑只比断点 retry 多出那条新消息：工具调用和结果都在，未完成的 assistant 已移出
      expect(resumed.shape).toEqual([...retried.shape, 'user']);
      expect(textOf(resumed.last)).toBe('Resumed and done.');
    }
  );

  it.each(['error', 'aborted'] as const)(
    '执行次数：带工具调用的 assistant 本身 %s 未完成（工具未执行），续跑后由模型重新发起，工具只执行一次',
    async (reason) => {
      const counted = countedTool('finish');
      const h = await harness(
        [
          {
            content: [{ type: 'toolCall', id: 'broken', name: 'adapter_test_tool', arguments: {} }],
            stopReason: reason,
            ...(reason === 'error' ? { errorMessage: 'stream reset mid tool call' } : {}),
          },
          toolCall('call-2'),
          { content: [{ type: 'text', text: 'Done.' }] },
        ],
        { tools: [counted.tool] }
      );
      await h.session.prompt('Use the tool, then report.');
      expect(counted.state.runs).toBe(0);
      expect(editUnfinishedAssistantForResume(h.session)).toBe(true);
      await h.session.prompt('<delegation-retry id="d">Continue.</delegation-retry>');
      expect(counted.state.runs).toBe(1);
      expect(shape(h.requests[1]!)).toEqual(['user', 'user']);
      expect(shape(h.requests[2]!)).toEqual([
        'user',
        'user',
        'assistant:toolUse:call-2',
        'toolResult:call-2',
      ]);
    }
  );

  it.each([false, true])(
    '审查回归：toolUse 尾部按工具结果是否存在决定清理（已有结果=%s）',
    async (hasResult) => {
      const h = await harness([{ content: [{ type: 'text', text: 'Done.' }] }]);
      h.manager.appendMessage({ role: 'user', content: 'Use tool.', timestamp: Date.now() });
      h.manager.appendMessage(assistant(model, toolCall('saved-call')));
      if (hasResult) {
        h.manager.appendMessage({
          role: 'toolResult',
          toolCallId: 'saved-call',
          toolName: 'adapter_test_tool',
          content: [{ type: 'text', text: 'saved result' }],
          isError: false,
          timestamp: Date.now(),
        });
      }
      h.session.refreshContext();
      expect(editUnfinishedAssistantForResume(h.session)).toBe(!hasResult);
      await h.session.prompt('Continue with new context.');
      expect(shape(h.requests[0]!)).toEqual(
        hasResult
          ? ['user', 'assistant:toolUse:saved-call', 'toolResult:saved-call', 'user']
          : ['user', 'user']
      );
    }
  );

  it('子代理续跑：中断时在跑的工具补一条结果未知的错误结果，不原样重放；已有结果的照旧', async () => {
    const counted = countedTool('finish');
    const h = await harness([{ content: [{ type: 'text', text: 'Checked state, done.' }] }], {
      tools: [counted.tool],
    });
    h.manager.appendMessage({ role: 'user', content: 'Run both.', timestamp: Date.now() });
    h.manager.appendMessage(
      assistant(model, {
        content: [
          { type: 'toolCall', id: 'done-call', name: 'adapter_test_tool', arguments: {} },
          { type: 'toolCall', id: 'inflight-call', name: 'adapter_test_tool', arguments: {} },
        ],
        stopReason: 'toolUse',
      })
    );
    h.manager.appendMessage({
      role: 'toolResult',
      toolCallId: 'done-call',
      toolName: 'adapter_test_tool',
      content: [{ type: 'text', text: 'saved result' }],
      isError: false,
      timestamp: Date.now(),
    });
    h.session.refreshContext();
    expect(settleInterruptedToolCalls(h.session)).toBe(1);
    await continueSessionActivity(h.session);
    expect(counted.state.runs).toBe(0);
    const request = h.requests[0]!;
    expect(shape(request)).toEqual([
      'user',
      'assistant:toolUse:done-call,inflight-call',
      'toolResult:done-call',
      'toolResult:inflight-call',
    ]);
    const [saved, synthetic] = request.messages.filter((message) => message.role === 'toolResult');
    expect(textOf(saved)).toBe('saved result');
    expect(synthetic).toMatchObject({ isError: true });
    expect(textOf(synthetic)).toBe(INTERRUPTED_TOOL_RESULT);
    // 合成结果落盘：之后再重开会话也不会被当成没跑过
    expect(
      h.manager
        .getBranch()
        .some(
          (entry) =>
            entry.type === 'message' &&
            entry.message.role === 'toolResult' &&
            entry.message.toolCallId === 'inflight-call'
        )
    ).toBe(true);
  });

  it.each(['stop', 'aborted', 'answered'] as const)(
    '子代理续跑：没有在跑的工具（%s）时不补结果',
    async (tail) => {
      const h = await harness([]);
      h.manager.appendMessage({ role: 'user', content: 'Go.', timestamp: Date.now() });
      h.manager.appendMessage(
        assistant(
          model,
          tail === 'stop'
            ? { content: [{ type: 'text', text: 'Finished.' }] }
            : { ...toolCall('call-1'), ...(tail === 'aborted' ? { stopReason: 'aborted' } : {}) }
        )
      );
      if (tail === 'answered') {
        h.manager.appendMessage({
          role: 'toolResult',
          toolCallId: 'call-1',
          toolName: 'adapter_test_tool',
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
          timestamp: Date.now(),
        });
      }
      h.session.refreshContext();
      const before = h.session.agent.state.messages.length;
      expect(settleInterruptedToolCalls(h.session)).toBe(0);
      expect(h.session.agent.state.messages).toHaveLength(before);
    }
  );

  it('续跑清理只动未完成的 assistant：正常结束的（如验收没过后补原因）保留', async () => {
    const h = await harness([{ content: [{ type: 'text', text: 'Fixed.' }] }]);
    h.manager.appendMessage({ role: 'user', content: 'Do it.', timestamp: Date.now() });
    h.manager.appendMessage(
      assistant(model, { content: [{ type: 'text', text: 'Finished once.' }] })
    );
    h.session.refreshContext();
    expect(editUnfinishedAssistantForResume(h.session)).toBe(false);
    await h.session.prompt(
      '<delegation-check-failed id="d">The acceptance check failed.</delegation-check-failed>'
    );
    expect(shape(h.requests[0]!)).toEqual(['user', 'assistant:stop:', 'user']);
  });

  it('重启续跑：中止的回复移出模型上下文，记一条续跑标记，展示投影据此给它打 restartResumed', async () => {
    const h = await harness([{ content: [{ type: 'text', text: 'Resumed and done.' }] }]);
    h.manager.appendMessage({ role: 'user', content: 'Write it.', timestamp: Date.now() });
    h.manager.appendMessage(
      assistant(model, {
        content: [{ type: 'text', text: 'Half written' }],
        stopReason: 'aborted',
        errorMessage: 'This operation was aborted',
      })
    );
    h.session.refreshContext();
    const targetId = abortedReplyEntryId(h.session);
    expect(targetId).toEqual(expect.any(String));
    expect(editUnfinishedAssistantForResume(h.session)).toBe(true);
    markRestartResumedReply(h.session, targetId!);
    await continueSessionActivity(h.session);
    expect(shape(h.requests[0]!)).toEqual(['user']);
    const displayed = buildSessionDisplayMessages(h.session) as Array<{
      role: string;
      restartResumed?: boolean;
    }>;
    expect(
      displayed.filter((message) => message.role === 'assistant').map((m) => m.restartResumed)
    ).toEqual([true, undefined]);
  });

  it('用户点停止等其它中止（没有续跑标记）：展示照原样，不打 restartResumed', async () => {
    const h = await harness([{ content: [{ type: 'text', text: 'Retry succeeded.' }] }]);
    h.manager.appendMessage({ role: 'user', content: 'Write it.', timestamp: Date.now() });
    h.manager.appendMessage(
      assistant(model, { content: [{ type: 'text', text: 'Half' }], stopReason: 'aborted' })
    );
    h.session.refreshContext();
    expect(editLatestAssistantForRetry(h.session)).toBe(true);
    await continueSessionActivity(h.session);
    const displayed = buildSessionDisplayMessages(h.session) as Array<{ restartResumed?: boolean }>;
    expect(displayed.some((message) => message.restartResumed)).toBe(false);
  });

  it('manual retry 用 canonical context edit 隐藏旧错误而保留原始 session entry', async () => {
    const current = await harness([{ content: [{ type: 'text', text: 'Retry succeeded.' }] }], {
      seedError: true,
    });

    expect(editLatestAssistantForRetry(current.session)).toBe(true);
    expect(current.session.agent.state.messages.at(-1)?.role).toBe('user');
    const settled = vi.fn();
    current.session.subscribe((event) => {
      if (event.type === 'agent_settled') settled();
    });
    await continueSessionActivity(current.session);

    expect(settled).toHaveBeenCalledTimes(1);
    expect(current.session.isIdle).toBe(true);
    expect(
      current.manager
        .getBranch()
        .filter((entry) => entry.type === 'message' && entry.message.role === 'user')
        .map((entry) => entry.type === 'message' && textOf(entry.message))
    ).toEqual(['Please retry this request.']);
    expect(current.requests).toHaveLength(1);
    expect(contextText(current.requests[0]!)).toContain('Please retry this request.');
    expect(contextText(current.requests[0]!)).not.toContain('old provider error response');
    expect(
      current.manager
        .getBranch()
        .some(
          (entry) =>
            entry.type === 'message' &&
            entry.message.role === 'assistant' &&
            textOf(entry.message).includes('old provider error response')
        )
    ).toBe(true);
    const displayedText = buildSessionDisplayMessages(current.session)
      .map((message) => textOf(message as { content?: unknown }))
      .join('\n');
    expect(displayedText).toContain('old provider error response');
    expect(displayedText).toContain('Retry succeeded.');
  });

  it('deferredContinueExtension：承诺动手却无工具时最多连续续推 4 次，调工具后清零且不落盘 nudge', async () => {
    const attempts: number[] = [];
    const current = await harness(
      [
        { content: [{ type: 'text', text: 'Let me check the files:' }] },
        { content: [{ type: 'text', text: '我先查一下配置文件。' }] },
        { content: [{ type: 'text', text: "I'll inspect the logs now." }] },
        { content: [{ type: 'text', text: '接下来我来运行测试。' }] },
        { content: [{ type: 'text', text: 'Let me check one more thing:' }] },
      ],
      {
        extensions: [
          deferredContinueExtension({
            onContinue: (attempt) => attempts.push(attempt),
          }),
        ],
      }
    );

    await current.session.prompt('Check the repo.');

    // 首次回复 + 最多 4 次连续自动续推 = 5 次模型请求
    expect(attempts).toEqual([1, 2, 3, 4]);
    expect(current.requests).toHaveLength(5);
    expect(contextText(current.requests[1]!)).toContain(DEFERRED_CONTINUE_NUDGE);
    // 引导消息以 display:false 隐藏条目进入模型上下文，不生成可见 user 消息
    const branch = current.manager.getBranch();
    const hiddenNudges = branch.filter(
      (entry) =>
        entry.type === 'custom_message' &&
        entry.customType === 'deferred-continue' &&
        entry.display === false
    );
    expect(hiddenNudges).toHaveLength(4);
  });

  it('deferredContinueExtension：有后台任务会叫醒会话时不续推，免得空转轮询', async () => {
    const onContinue = vi.fn();
    const current = await harness(
      [{ content: [{ type: 'text', text: 'Let me check the test output.' }] }],
      { extensions: [deferredContinueExtension({ willBeWoken: () => true, onContinue })] }
    );
    await current.session.prompt('Run the suite in the background.');
    expect(onContinue).not.toHaveBeenCalled();
    expect(current.requests).toHaveLength(1);
  });

  it('deferredContinueExtension：Plan 模式、问句或实际调用工具时不误触发', async () => {
    let planActive = true;
    const attempts: number[] = [];
    const current = await harness(
      [
        { content: [{ type: 'text', text: 'Let me check the files:' }] },
        { content: [{ type: 'text', text: 'Should I check the files?' }] },
      ],
      {
        extensions: [
          deferredContinueExtension({
            isPlanMode: () => planActive,
            onContinue: (attempt) => attempts.push(attempt),
          }),
        ],
      }
    );

    await current.session.prompt('Plan first.');
    expect(attempts).toEqual([]);
    expect(current.requests).toHaveLength(1);

    planActive = false;
    await current.session.prompt('Ask me before editing.');
    expect(attempts).toEqual([]);
    expect(current.requests).toHaveLength(2);
  });

  it('steerSkipToolsExtension：多工具批次中有用户插话入队时短路尚未启动的后续工具', async () => {
    let sessionRef: Harness['session'] | undefined;
    const executed: string[] = [];
    const firstTool: ToolDefinition = {
      name: 'first_seq_tool',
      label: 'First sequential tool',
      description: 'Runs first and triggers a queued user steer.',
      parameters: Type.Object({}),
      executionMode: 'sequential',
      execute: async () => {
        executed.push('first');
        await sessionRef?.steer('Stop and check README instead.');
        return { content: [{ type: 'text', text: 'first done' }], details: undefined };
      },
    };
    const secondTool: ToolDefinition = {
      name: 'second_seq_tool',
      label: 'Second sequential tool',
      description: 'Should be skipped when steer is already queued.',
      parameters: Type.Object({}),
      executionMode: 'sequential',
      execute: async () => {
        executed.push('second');
        return { content: [{ type: 'text', text: 'second done' }], details: undefined };
      },
    };

    const current = await harness(
      [
        {
          content: [
            { type: 'toolCall', id: 'c1', name: 'first_seq_tool', arguments: {} },
            { type: 'toolCall', id: 'c2', name: 'second_seq_tool', arguments: {} },
          ],
          stopReason: 'toolUse',
        },
        { content: [{ type: 'text', text: 'Reading your new steering message.' }] },
      ],
      {
        tools: [firstTool, secondTool],
        extensions: [
          steerSkipToolsExtension({
            hasQueuedSteer: () => Boolean(sessionRef && hasQueuedSteeringMessages(sessionRef)),
          }),
        ],
      }
    );
    sessionRef = current.session;

    await current.session.prompt('Run both tools.');

    expect(executed).toEqual(['first']);
    expect(current.requests).toHaveLength(2);
    const secondRequestText = contextText(current.requests[1]!);
    expect(secondRequestText).toContain(STEER_SKIPPED_TOOL_REASON);
    expect(secondRequestText).toContain('Stop and check README instead.');
  });

  it('steerSkipToolsExtension：插件 / 系统注入的 custom 消息入队时不谎称用户插话、不拦后续工具', async () => {
    let sessionRef: Harness['session'] | undefined;
    const executed: string[] = [];
    const tool = (name: string, run?: () => Promise<void>): ToolDefinition => ({
      name,
      label: name,
      description: name,
      parameters: Type.Object({}),
      executionMode: 'sequential',
      execute: async () => {
        executed.push(name);
        await run?.();
        return { content: [{ type: 'text', text: `${name} done` }], details: undefined };
      },
    });
    const current = await harness(
      [
        {
          content: [
            { type: 'toolCall', id: 'c1', name: 'first_seq_tool', arguments: {} },
            { type: 'toolCall', id: 'c2', name: 'second_seq_tool', arguments: {} },
          ],
          stopReason: 'toolUse',
        },
        { content: [{ type: 'text', text: 'Done.' }] },
      ],
      {
        tools: [
          tool('first_seq_tool', async () => {
            await sessionRef?.sendCustomMessage(
              { customType: 'plugin', content: 'CI finished', display: true },
              { deliverAs: 'steer', triggerTurn: true }
            );
          }),
          tool('second_seq_tool'),
        ],
        extensions: [
          steerSkipToolsExtension({
            hasQueuedSteer: () => Boolean(sessionRef && hasQueuedSteeringMessages(sessionRef)),
          }),
        ],
      }
    );
    sessionRef = current.session;
    await current.session.prompt('Run both tools.');
    expect(executed).toEqual(['first_seq_tool', 'second_seq_tool']);
    expect(contextText(current.requests[1]!)).toContain('CI finished');
  });

  it('steerSkipToolsExtension：enabled=false 时不拦后续工具', async () => {
    let sessionRef: Harness['session'] | undefined;
    const executed: string[] = [];
    const firstTool: ToolDefinition = {
      name: 'first_seq_tool',
      label: 'First sequential tool',
      description: 'Runs first and queues a steer.',
      parameters: Type.Object({}),
      executionMode: 'sequential',
      execute: async () => {
        executed.push('first');
        await sessionRef?.steer('User note');
        return { content: [{ type: 'text', text: 'first done' }], details: undefined };
      },
    };
    const secondTool: ToolDefinition = {
      name: 'second_seq_tool',
      label: 'Second sequential tool',
      description: 'Runs even with queued steer when disabled.',
      parameters: Type.Object({}),
      executionMode: 'sequential',
      execute: async () => {
        executed.push('second');
        return { content: [{ type: 'text', text: 'second done' }], details: undefined };
      },
    };

    const current = await harness(
      [
        {
          content: [
            { type: 'toolCall', id: 'c1', name: 'first_seq_tool', arguments: {} },
            { type: 'toolCall', id: 'c2', name: 'second_seq_tool', arguments: {} },
          ],
          stopReason: 'toolUse',
        },
        { content: [{ type: 'text', text: 'Done.' }] },
      ],
      {
        tools: [firstTool, secondTool],
        extensions: [
          steerSkipToolsExtension({
            enabled: false,
            hasQueuedSteer: () => Boolean(sessionRef && hasQueuedSteeringMessages(sessionRef)),
          }),
        ],
      }
    );
    sessionRef = current.session;

    await current.session.prompt('Run both tools.');
    expect(executed).toEqual(['first', 'second']);
  });

  it('崩溃续跑：settleInterruptedToolCalls(reason=crash) 为截断的在途工具写入明确崩溃桩结果', async () => {
    const h = await harness([{ content: [{ type: 'text', text: 'Verified state after crash.' }] }]);
    h.manager.appendMessage({ role: 'user', content: 'Edit file.', timestamp: Date.now() });
    h.manager.appendMessage(
      assistant(model, {
        content: [
          { type: 'toolCall', id: 'crashed-call', name: 'adapter_test_tool', arguments: {} },
        ],
        stopReason: 'toolUse',
      })
    );
    h.session.refreshContext();

    expect(settleInterruptedToolCalls(h.session, { reason: 'crash' })).toBe(1);
    await continueSessionActivity(h.session);

    const request = h.requests[0]!;
    const toolResult = request.messages.find((message) => message.role === 'toolResult');
    expect(toolResult).toMatchObject({ toolCallId: 'crashed-call', isError: true });
    expect(textOf(toolResult)).toBe(CRASH_INTERRUPTED_TOOL_RESULT);
    expect(textOf(toolResult)).toContain('result is unknown due to crash');
  });
});
