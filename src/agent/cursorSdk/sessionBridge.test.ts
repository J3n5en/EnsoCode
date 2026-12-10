import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeContext } from '@earendil-works/pi-ai';
import { CURSOR_SDK_API_ID } from '@shared/cursorSdk/constants';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createContextRecoveryStore } from '../contextRecovery';
import {
  configureCursorSdkAgentDataDir,
  setCursorSdkOneShotLoaderForTests,
  streamCursorSdk,
} from './provider';
import type { CursorSdkAgent, CursorSdkModule, CursorSdkRun } from './sdkLoader';
import { attachCursorSdkBridgeToSession } from './sessionBridge';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-cursor-sdk-bridge-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setCursorSdkOneShotLoaderForTests(undefined);
  configureCursorSdkAgentDataDir(undefined);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeSession(
  tools: Array<{
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    execute: (
      id: string,
      params: Record<string, unknown>
    ) => Promise<{
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    }>;
  }>
) {
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const appended: unknown[] = [];
  const messages: Array<Record<string, unknown>> = [];

  const emit = (event: Record<string, unknown>) => {
    for (const listener of listeners) listener(event);
  };

  const agent = {
    state: { messages, tools },
    streamFunction: (model: unknown, context: unknown, options: unknown) =>
      streamCursorSdk(model as never, context as never, options as never),
    steer: vi.fn(),
  };

  const session = {
    agent,
    messages,
    thinkingLevel: 'medium',
    _emit: emit,
    subscribe: (listener: (event: Record<string, unknown>) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose: vi.fn(),
    sessionManager: {
      appendMessage: (msg: unknown) => appended.push(msg),
    },
  };

  return { session, listeners, appended, messages, emit };
}

describe('cursorSdk sessionBridge', () => {
  it('streams thinking/text, runs customTools with sanitized toolCallId, resumes, and blocks non-loop calls', async () => {
    const dir = makeTempDir();
    const createdCalls: unknown[] = [];
    const resumedCalls: Array<{ agentId: string; options: unknown }> = [];
    const steeredTexts: string[] = [];
    let turnNum = 0;

    const fakeModule: CursorSdkModule = {
      JsonlLocalAgentStore: class {},
      configureCursorSdk: () => {},
      Cursor: {
        me: async () => ({ apiKeyName: 'test' }),
        models: { list: async () => [] },
      },
      Agent: {
        async create(options) {
          createdCalls.push(options);
          return makeAgent('sdk-agent-1');
        },
        async resume(agentId, options) {
          resumedCalls.push({ agentId, options });
          return makeAgent(agentId);
        },
      },
    };

    function makeAgent(agentId: string): CursorSdkAgent {
      return {
        agentId,
        close: () => {},
        summarize: async () => {
          throw new Error('unused');
        },
        async send(_msg, sendOpts) {
          turnNum += 1;
          const currentTurn = turnNum;
          const run: CursorSdkRun = {
            id: `run-${currentTurn}`,
            agentId,
            status: 'running',
            cancel: async () => {},
            steer: async (text) => {
              steeredTexts.push(text);
              return 'complete_delivered';
            },
            async *stream() {
              if (currentTurn === 1) {
                await sendOpts?.onDelta?.({
                  update: { type: 'thinking-delta', text: 'Let me read it.' },
                });
                const tool = sendOpts?.local?.customTools?.read;
                expect(tool).toBeDefined();
                const toolOut = await tool!.execute(
                  { path: 'README.md' },
                  { toolCallId: 'raw-call-id\nwith-newline', sessionId: agentId }
                );
                expect(toolOut).toEqual({
                  content: [{ type: 'text', text: 'Magic=42' }],
                });
                await sendOpts?.onDelta?.({
                  update: { type: 'text-delta', text: 'Answer is 42.' },
                });
              } else {
                await sendOpts?.onDelta?.({
                  update: { type: 'text-delta', text: 'Still 42.' },
                });
              }
              yield {
                type: 'usage',
                usage: {
                  inputTokens: 100,
                  outputTokens: 20,
                  cacheReadTokens: 50,
                  cacheWriteTokens: 0,
                  totalTokens: 120,
                },
              };
            },
            wait: async () => ({
              id: `run-${currentTurn}`,
              status: 'finished',
              result: currentTurn === 1 ? 'Answer is 42.' : 'Still 42.',
              usage: {
                inputTokens: 100,
                outputTokens: 20,
                cacheReadTokens: 50,
                cacheWriteTokens: 0,
                totalTokens: 120,
              },
            }),
          };
          return run;
        },
      };
    }

    const readTool = {
      name: 'read',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
      execute: vi.fn(async (_id: string, params: Record<string, unknown>) => ({
        content: [{ type: 'text', text: params.path === 'README.md' ? 'Magic=42' : '' }],
      })),
    };

    const { session, messages, appended, emit } = createFakeSession([readTool]);
    const observedEvents: Array<Record<string, unknown>> = [];
    session.subscribe((ev) => observedEvents.push(ev));

    attachCursorSdkBridgeToSession(session as never, {
      ensoSessionId: 'enso-s1',
      cwd: dir,
      sessionDir: dir,
      agentDataDir: dir,
      planActive: () => false,
      loadSdk: async () => fakeModule,
    });

    const model = {
      id: 'composer-2.5',
      name: 'Composer 2.5',
      provider: 'custom-cursor',
      api: CURSOR_SDK_API_ID,
    };

    // 1. Non-loop call (no convertToLlm) must bypass sessionBridge and never touch the session's SDK agent
    const sideStream = session.agent.streamFunction(
      model,
      { messages: [{ role: 'user', content: [{ type: 'text', text: 'summarize' }] }] },
      { apiKey: 'grok_test_key' }
    );
    const sideMsg = await sideStream.result();
    expect(sideMsg.stopReason).toBe('error');
    expect(createdCalls).toHaveLength(0);

    // 2. Turn 1: creates local agent, runs customTool, settles toolCall + toolResult without '\n' in IDs
    const user1 = { role: 'user', content: [{ type: 'text', text: 'Read README.md' }] };
    messages.push(user1);
    const turn1Stream = session.agent.streamFunction(
      model,
      { messages: [...messages] },
      { apiKey: 'grok_test_key', convertToLlm: (x: unknown) => x }
    );
    const final1 = await turn1Stream.result();
    expect(final1.stopReason).toBe('stop');
    expect(final1.usage.totalTokens).toBe(120);
    messages.push(final1 as unknown as Record<string, unknown>);
    emit({ type: 'message_end', message: final1 });

    expect(createdCalls).toHaveLength(1);
    expect(readTool.execute).toHaveBeenCalledTimes(1);
    const executedToolCallId = readTool.execute.mock.calls[0]?.[0] ?? '';
    expect(executedToolCallId).toMatch(/^enso_/);
    expect(executedToolCallId).not.toContain('\n');

    // Settled messages should contain assistant(toolCall), toolResult, then final assistant(text only)
    expect(appended).toHaveLength(2);
    expect((final1.content as Array<{ type: string }>).some((c) => c.type === 'toolCall')).toBe(
      false
    );
    expect(observedEvents.some((e) => e.type === 'tool_execution_start')).toBe(true);
    expect(observedEvents.some((e) => e.type === 'tool_execution_end')).toBe(true);

    // 3. Turn 2: resumes existing sdk-agent-1
    const user2 = { role: 'user', content: [{ type: 'text', text: 'Confirm again' }] };
    messages.push(user2);
    const turn2Stream = session.agent.streamFunction(
      model,
      { messages: [...messages] },
      { apiKey: 'grok_test_key', convertToLlm: (x: unknown) => x }
    );
    const final2 = await turn2Stream.result();
    expect(final2.stopReason).toBe('stop');
    expect(resumedCalls).toHaveLength(1);
    expect(resumedCalls[0]?.agentId).toBe('sdk-agent-1');
  });

  it('delivers instructions and prior history on the turn after a slash-command passthrough', async () => {
    const dir = makeTempDir();
    const sent: string[] = [];
    let created = 0;
    const makeAgent = (agentId: string): CursorSdkAgent => ({
      agentId,
      close: () => {},
      summarize: async () => {
        throw new Error('unused');
      },
      async send(msg, sendOpts) {
        sent.push(typeof msg === 'string' ? msg : msg.text);
        return {
          id: 'run',
          agentId,
          status: 'running',
          cancel: async () => {},
          async *stream() {
            await sendOpts?.onDelta?.({ update: { type: 'text-delta', text: 'reply' } });
            yield { type: 'status', status: 'running' };
          },
          wait: async () => ({ id: 'run', status: 'finished' }),
        };
      },
    });
    const fakeModule: CursorSdkModule = {
      JsonlLocalAgentStore: class {},
      configureCursorSdk: () => {},
      Cursor: { me: async () => ({ apiKeyName: 'test' }), models: { list: async () => [] } },
      Agent: {
        create: async () => makeAgent(`sdk-agent-${++created}`),
        resume: async (agentId) => makeAgent(agentId),
      },
    };
    const { session, messages } = createFakeSession([]);
    attachCursorSdkBridgeToSession(session as never, {
      ensoSessionId: 'enso-slash',
      cwd: dir,
      sessionDir: dir,
      agentDataDir: dir,
      planActive: () => false,
      loadSdk: async () => fakeModule,
    });
    const model = { id: 'composer-2.5', provider: 'custom-cursor', api: CURSOR_SDK_API_ID };
    const turn = async (text: string) => {
      messages.push({ role: 'user', content: [{ type: 'text', text }] });
      const stream = session.agent.streamFunction(
        model,
        { messages: [...messages] },
        { apiKey: 'grok_test_key', convertToLlm: (x: unknown) => x }
      );
      messages.push((await stream.result()) as unknown as Record<string, unknown>);
    };

    await turn('/tmp/notes.txt what is in this file');
    await turn('continue');

    expect(sent[0]).toBe('/tmp/notes.txt what is in this file');
    expect(sent[1]).toContain('<enso_instructions>');
    expect(sent[1]).toContain('<prior_conversation>');
    expect(sent[1]).toContain('/tmp/notes.txt what is in this file');

    await turn('/compact-like command');
    await turn('and then?');
    expect(sent[2]).toBe('/compact-like command');
    expect(sent[3]).not.toContain('<enso_instructions>');
    expect(created).toBe(2);
  });

  it('keeps each EnsoCode session in its own SDK store directory so deletion can drop it', async () => {
    const dir = makeTempDir();
    const storeRoots: string[] = [];
    const passedStores: unknown[] = [];
    const makeAgent = (agentId: string): CursorSdkAgent => ({
      agentId,
      close: () => {},
      summarize: async () => {
        throw new Error('unused');
      },
      async send() {
        return {
          id: 'run',
          agentId,
          status: 'running',
          cancel: async () => {},
          async *stream() {
            yield { type: 'status', status: 'running' };
          },
          wait: async () => ({ id: 'run', status: 'finished', result: 'done' }),
        };
      },
    });
    const fakeModule: CursorSdkModule = {
      JsonlLocalAgentStore: class {
        constructor(rootDir: string) {
          storeRoots.push(rootDir);
        }
      },
      configureCursorSdk: () => {},
      Cursor: { me: async () => ({ apiKeyName: 'test' }), models: { list: async () => [] } },
      Agent: {
        create: async (opts) => {
          passedStores.push((opts as { local?: { store?: unknown } }).local?.store);
          return makeAgent('agent');
        },
        resume: async (agentId) => makeAgent(agentId),
      },
    };
    const runOne = async (ensoSessionId: string) => {
      const { session, messages } = createFakeSession([]);
      attachCursorSdkBridgeToSession(session as never, {
        ensoSessionId,
        cwd: dir,
        sessionDir: path.join(dir, 'sessions'),
        agentDataDir: dir,
        planActive: () => false,
        loadSdk: async () => fakeModule,
      });
      messages.push({ role: 'user', content: [{ type: 'text', text: 'hi' }] });
      const stream = session.agent.streamFunction(
        { id: 'composer-2.5', provider: 'custom-cursor', api: CURSOR_SDK_API_ID },
        { messages: [...messages] },
        { apiKey: 'grok_test_key', convertToLlm: (x: unknown) => x }
      );
      await stream.result();
    };

    await runOne('parent-1');
    await runOne('parent-1::cw-a');

    expect(storeRoots).toEqual([
      path.join(dir, 'cursor-sdk-store', 'parent-1'),
      path.join(dir, 'cursor-sdk-store', encodeURIComponent('parent-1::cw-a')),
    ]);
    expect(passedStores[0]).not.toBe(passedStores[1]);
  });

  it('re-injects <enso_instructions> on the next resumed turn after Cursor SDK auto-compaction', async () => {
    const dir = makeTempDir();
    const sentTexts: string[] = [];
    let turnNum = 0;

    const fakeModule: CursorSdkModule = {
      JsonlLocalAgentStore: class {},
      configureCursorSdk: () => {},
      Cursor: {
        me: async () => ({ apiKeyName: 'test' }),
        models: { list: async () => [] },
      },
      Agent: {
        async create() {
          return makeAgent('sdk-compact-1');
        },
        async resume(agentId) {
          return makeAgent(agentId);
        },
      },
    };

    function makeAgent(agentId: string): CursorSdkAgent {
      return {
        agentId,
        close: () => {},
        summarize: async () => {
          throw new Error('unused');
        },
        async send(msg, sendOpts) {
          turnNum += 1;
          const currentTurn = turnNum;
          sentTexts.push(typeof msg === 'string' ? msg : msg.text);
          return {
            id: `run-compact-${currentTurn}`,
            agentId,
            status: 'running',
            cancel: async () => {},
            async *stream() {
              if (currentTurn === 2) {
                yield { type: 'summary', status: 'completed' };
              } else if (currentTurn === 3) {
                // Failed summarization leaves conversation unchanged and must not trigger reinject
                yield { type: 'summary', status: 'error' };
                await sendOpts?.onDelta?.({
                  update: { type: 'summary-completed', failed: true },
                });
              }
              await sendOpts?.onDelta?.({
                update: { type: 'text-delta', text: `Reply ${currentTurn}` },
              });
            },
            wait: async () => ({
              id: `run-compact-${currentTurn}`,
              status: 'finished',
              result: `Reply ${currentTurn}`,
            }),
          };
        },
      };
    }

    const { session, messages } = createFakeSession([]);
    attachCursorSdkBridgeToSession(session as never, {
      ensoSessionId: 'enso-compact-1',
      cwd: dir,
      sessionDir: dir,
      agentDataDir: dir,
      planActive: () => false,
      loadSdk: async () => fakeModule,
    });

    const model = {
      id: 'composer-2.5',
      name: 'Composer 2.5',
      provider: 'custom-cursor',
      api: CURSOR_SDK_API_ID,
    };

    const runUserTurn = async (text: string) => {
      messages.push({ role: 'user', content: [{ type: 'text', text }] });
      const res = await session.agent
        .streamFunction(
          model,
          { messages: [...messages] },
          { apiKey: 'grok_test_key', convertToLlm: (x: unknown) => x }
        )
        .result();
      expect(res.stopReason).toBe('stop');
      messages.push(res as unknown as Record<string, unknown>);
    };

    // Turn 1: fresh agent -> includes <enso_instructions>
    await runUserTurn('First message');
    expect(sentTexts[0]).toContain('<enso_instructions>');

    // Turn 2: resumed -> bare user text; SDK emits summary completed during this turn
    await runUserTurn('Second message');
    expect(sentTexts[1]).toBe('Second message');

    // Turn 3: resumed after SDK compaction -> re-injects <enso_instructions>
    await runUserTurn('Third message');
    expect(sentTexts[2]).toContain('<enso_instructions>');
    expect(sentTexts[2]).toContain('<user_request>\nThird message\n</user_request>');

    // Turn 4: Turn 3 only had a failed summary -> back to bare user text
    await runUserTurn('Fourth message');
    expect(sentTexts[3]).toBe('Fourth message');
  });

  it('puts the skill list in the system append sent to the SDK', async () => {
    const dir = makeTempDir();
    const sent: string[] = [];
    const fakeModule: CursorSdkModule = {
      JsonlLocalAgentStore: class {},
      configureCursorSdk: () => {},
      Cursor: {
        me: async () => ({ apiKeyName: 'test' }),
        models: { list: async () => [] },
      },
      Agent: {
        async create() {
          return {
            agentId: 'sdk-skills',
            close: () => {},
            summarize: async () => {
              throw new Error('unused');
            },
            async send(message) {
              sent.push(typeof message === 'string' ? message : message.text);
              return {
                id: 'run-skills',
                agentId: 'sdk-skills',
                status: 'finished',
                cancel: async () => {},
                async *stream() {
                  yield {
                    type: 'usage',
                    usage: {
                      inputTokens: 1,
                      outputTokens: 1,
                      cacheReadTokens: 0,
                      cacheWriteTokens: 0,
                      totalTokens: 2,
                    },
                  };
                },
                wait: async () => ({
                  id: 'run-skills',
                  status: 'finished',
                  result: 'ok',
                  usage: {
                    inputTokens: 1,
                    outputTokens: 1,
                    cacheReadTokens: 0,
                    cacheWriteTokens: 0,
                    totalTokens: 2,
                  },
                }),
              };
            },
          };
        },
        async resume() {
          throw new Error('unused');
        },
      },
    };

    const { session, messages } = createFakeSession([]);
    attachCursorSdkBridgeToSession(session as never, {
      ensoSessionId: 'enso-skills',
      cwd: dir,
      sessionDir: dir,
      agentDataDir: dir,
      planActive: () => false,
      loadSdk: async () => fakeModule,
      skills: () => [
        {
          name: 'zeta',
          description: 'later playbook',
          filePath: '/skills/zeta/SKILL.md',
        },
        {
          name: 'hidden-skill',
          description: 'HIDDEN-SKILL-TOKEN',
          filePath: '/skills/hidden/SKILL.md',
          disableModelInvocation: true,
        },
        {
          name: 'alpha',
          description: 'first playbook',
          filePath: '/skills/alpha/SKILL.md',
        },
      ],
    });

    messages.push({ role: 'user', content: [{ type: 'text', text: 'hello' }] });
    const result = await session.agent
      .streamFunction(
        {
          id: 'composer-2.5',
          name: 'Composer 2.5',
          provider: 'custom-cursor',
          api: CURSOR_SDK_API_ID,
        },
        { messages: [...messages] },
        { apiKey: 'grok_test_key', convertToLlm: (value: unknown) => value }
      )
      .result();
    expect(result.stopReason).toBe('stop');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('- alpha [/skills/alpha/SKILL.md] — first playbook');
    expect(sent[0]).toContain('- zeta [/skills/zeta/SKILL.md] — later playbook');
    expect(sent[0]?.indexOf('- alpha ')).toBeLessThan(sent[0]?.indexOf('- zeta ') ?? -1);
    expect(sent[0]).not.toContain('HIDDEN-SKILL-TOKEN');
    expect(sent[0]).not.toContain('hidden-skill');
  });
});

describe('cursorSdk one-shot completion', () => {
  const model = {
    id: 'composer-2.5',
    name: 'Composer 2.5',
    provider: 'custom-cursor',
    api: CURSOR_SDK_API_ID,
  };

  it('runs tool-free one-shot completion with inline system prompt and cleans up temp dir', async () => {
    const configured: unknown[] = [];
    const createdOptions: Array<{
      apiKey?: string;
      model?: { id: string };
      tools?: string[];
      local?: { cwd?: string; settingSources?: string[]; store?: unknown };
    }> = [];
    const sentPayloads: unknown[] = [];
    const closed = vi.fn();

    const fakeModule: CursorSdkModule = {
      JsonlLocalAgentStore: class {
        constructor(public readonly root: string) {}
      },
      configureCursorSdk: (opts) => configured.push(opts),
      Cursor: {
        me: async () => ({ apiKeyName: 'test' }),
        models: { list: async () => [] },
      },
      Agent: {
        async create(options) {
          createdOptions.push(options as never);
          return {
            agentId: 'oneshot-agent-1',
            close: closed,
            summarize: async () => {
              throw new Error('unused');
            },
            async send(payload, sendOpts) {
              sentPayloads.push(payload);
              return {
                id: 'run-oneshot-1',
                agentId: 'oneshot-agent-1',
                status: 'running',
                cancel: async () => {},
                async *stream() {
                  await sendOpts?.onDelta?.({
                    update: { type: 'text-delta', text: '修复登录' },
                  });
                  await sendOpts?.onDelta?.({
                    update: { type: 'text-delta', text: '跳转循环' },
                  });
                  yield {
                    type: 'usage',
                    usage: { inputTokens: 30, outputTokens: 8, totalTokens: 38 },
                  };
                },
                wait: async () => ({
                  id: 'run-oneshot-1',
                  status: 'finished',
                  result: '修复登录跳转循环',
                  usage: { inputTokens: 30, outputTokens: 8, totalTokens: 38 },
                }),
              };
            },
          };
        },
        async resume() {
          throw new Error('one-shot must not resume');
        },
      },
    };

    setCursorSdkOneShotLoaderForTests(async () => fakeModule);

    const transcript = normalizeContext({
      systemPrompt: 'Generate a short title only.',
      messages: [{ role: 'user', content: '登录一直循环跳转怎么排查', timestamp: Date.now() }],
    });
    const stream = streamCursorSdk(
      model as never,
      transcript as never,
      { apiKey: 'grok_oneshot_key' } as never
    );

    const result = await stream.result();
    expect(result.stopReason).toBe('stop');
    expect(result.content).toEqual([{ type: 'text', text: '修复登录跳转循环' }]);
    expect(result.usage.totalTokens).toBe(38);
    expect(configured).toEqual([{ local: { useHttp1ForAgent: true } }]);
    expect(createdOptions).toHaveLength(1);
    expect(createdOptions[0]?.tools).toEqual([]);
    expect(createdOptions[0]?.local?.settingSources).toEqual([]);
    expect(closed).toHaveBeenCalledTimes(1);

    const tmpCwd = createdOptions[0]?.local?.cwd;
    expect(typeof tmpCwd).toBe('string');
    expect(fs.existsSync(tmpCwd!)).toBe(false);

    expect(typeof sentPayloads[0]).toBe('string');
    expect(sentPayloads[0]).toContain('<system_instructions>\nGenerate a short title only.');
    expect(sentPayloads[0]).toContain('登录一直循环跳转怎么排查');
  });

  it('falls back to final.result when no text-delta is emitted', async () => {
    const fakeModule: CursorSdkModule = {
      JsonlLocalAgentStore: class {},
      configureCursorSdk: () => {},
      Cursor: {
        me: async () => ({ apiKeyName: 'test' }),
        models: { list: async () => [] },
      },
      Agent: {
        async create() {
          return {
            agentId: 'oneshot-fallback',
            close: () => {},
            summarize: async () => {
              throw new Error('unused');
            },
            async send() {
              return {
                id: 'run-fallback',
                agentId: 'oneshot-fallback',
                status: 'finished',
                cancel: async () => {},
                stream: () =>
                  ({
                    [Symbol.asyncIterator]: () => ({
                      next: async () => ({ done: true as const, value: undefined }),
                    }),
                  }) as never,
                wait: async () => ({
                  id: 'run-fallback',
                  status: 'finished',
                  result: '会话标题总结',
                }),
              };
            },
          };
        },
        async resume() {
          throw new Error('unused');
        },
      },
    };

    setCursorSdkOneShotLoaderForTests(async () => fakeModule);
    const result = await streamCursorSdk(
      model as never,
      { messages: [{ role: 'user', content: 'test' }] } as never,
      { apiKey: 'grok_oneshot_key' } as never
    ).result();

    expect(result.stopReason).toBe('stop');
    expect(result.content).toEqual([{ type: 'text', text: '会话标题总结' }]);
  });

  it('cancels the active SDK run when AbortSignal fires and short-circuits pre-aborted signals', async () => {
    const createSpy = vi.fn();
    const cancelSpy = vi.fn(async () => {});

    const fakeModule: CursorSdkModule = {
      JsonlLocalAgentStore: class {},
      configureCursorSdk: () => {},
      Cursor: {
        me: async () => ({ apiKeyName: 'test' }),
        models: { list: async () => [] },
      },
      Agent: {
        async create() {
          createSpy();
          return {
            agentId: 'oneshot-abort',
            close: () => {},
            summarize: async () => {
              throw new Error('unused');
            },
            async send() {
              let resolveCancel!: () => void;
              const cancelled = new Promise<void>((resolve) => {
                resolveCancel = resolve;
              });
              return {
                id: 'run-abort',
                agentId: 'oneshot-abort',
                status: 'running',
                cancel: async () => {
                  await cancelSpy();
                  resolveCancel();
                },
                stream: () =>
                  ({
                    async *[Symbol.asyncIterator]() {
                      await cancelled;
                      yield { type: 'cancelled' };
                    },
                  })[Symbol.asyncIterator](),
                wait: async () => ({
                  id: 'run-abort',
                  status: 'cancelled',
                }),
              };
            },
          };
        },
        async resume() {
          throw new Error('unused');
        },
      },
    };

    setCursorSdkOneShotLoaderForTests(async () => fakeModule);

    // Pre-aborted signal must not create an SDK agent
    const preAborted = new AbortController();
    preAborted.abort();
    const preResult = await streamCursorSdk(
      model as never,
      { messages: [{ role: 'user', content: 'test' }] } as never,
      { apiKey: 'grok_oneshot_key', signal: preAborted.signal } as never
    ).result();
    expect(preResult.stopReason).toBe('aborted');
    expect(createSpy).not.toHaveBeenCalled();

    // Mid-flight abort triggers run.cancel()
    const controller = new AbortController();
    const pending = streamCursorSdk(
      model as never,
      { messages: [{ role: 'user', content: 'test' }] } as never,
      { apiKey: 'grok_oneshot_key', signal: controller.signal } as never
    ).result();
    await vi.waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    controller.abort();
    const abortedResult = await pending;
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(abortedResult.stopReason).toBe('aborted');
  });

  it('replays pending contextRecovery across failed turns and acks only after native agentId persists', async () => {
    const dir = makeTempDir();
    const recovery = createContextRecoveryStore({
      filePath: path.join(dir, 'context-recovery.json'),
    });
    const sentPrompts: string[] = [];
    const createdAgents: string[] = [];
    const resumedAgents: string[] = [];
    let callCount = 0;

    const fakeModule: CursorSdkModule = {
      JsonlLocalAgentStore: class {},
      configureCursorSdk: () => {},
      Cursor: {
        me: async () => ({ apiKeyName: 'test' }),
        models: { list: async () => [] },
      },
      Agent: {
        async create() {
          const agentId = `cursor-recovered-${createdAgents.length + 1}`;
          createdAgents.push(agentId);
          return makeAgent(agentId);
        },
        async resume(agentId) {
          resumedAgents.push(agentId);
          return makeAgent(agentId);
        },
      },
    };

    function makeAgent(agentId: string): CursorSdkAgent {
      return {
        agentId,
        close: () => {},
        summarize: async () => {
          throw new Error('unused');
        },
        async send(msg) {
          callCount += 1;
          sentPrompts.push(typeof msg === 'string' ? msg : msg.text);
          const attempt = callCount;
          const run: CursorSdkRun = {
            id: `run-${attempt}`,
            agentId,
            status: 'running',
            cancel: async () => {},
            stream: () =>
              ({
                async *[Symbol.asyncIterator]() {
                  yield { type: 'done' };
                },
              })[Symbol.asyncIterator](),
            wait: async () =>
              attempt === 1
                ? { id: `run-${attempt}`, status: 'error', error: { message: 'transient boom' } }
                : { id: `run-${attempt}`, status: 'finished', result: `reply-${attempt}` },
          };
          return run;
        },
      };
    }

    const { session } = createFakeSession([]);
    const bridge = attachCursorSdkBridgeToSession(session as never, {
      ensoSessionId: 'enso-cursor-rec',
      cwd: dir,
      sessionDir: path.join(dir, 'sessions'),
      agentDataDir: path.join(dir, 'agent-data'),
      planActive: () => false,
      loadSdk: async () => fakeModule,
      contextRecovery: recovery,
    });

    recovery.markPending({
      sessionId: 'enso-cursor-rec',
      fromHarness: 'agy',
      toHarness: 'cursorSdk',
    });

    const baseMessages = [
      { role: 'user', content: 'old question' },
      { role: 'assistant', content: 'old answer from agy' },
      { role: 'user', content: 'continue on cursor' },
    ];

    // Turn 1 fails -> recovery must remain pending and not be acked
    const first = await bridge.runTurn({
      messages: baseMessages,
      modelId: 'claude-4-sonnet',
      providerId: 'cursor',
      apiKey: 'key-1',
      onText: () => {},
      onThinking: () => {},
      onTool: () => {},
    });
    expect(first.stopReason).toBe('error');
    expect(recovery.hasPending('enso-cursor-rec')).toBe(true);
    expect(recovery.getPending('enso-cursor-rec')?.attemptCount).toBe(1);
    expect(sentPrompts[0]).toContain(
      '<context_recovery from_harness="agy" to_harness="cursorSdk" attempt="1">'
    );
    expect(sentPrompts[0]).toContain('old answer from agy');
    expect(sentPrompts[0]).not.toContain('<prior_conversation>');

    // Turn 2 succeeds -> ack clears pending recovery with new native agentId
    const second = await bridge.runTurn({
      messages: baseMessages,
      modelId: 'claude-4-sonnet',
      providerId: 'cursor',
      apiKey: 'key-1',
      onText: () => {},
      onThinking: () => {},
      onTool: () => {},
    });
    expect(second.stopReason).toBe('stop');
    expect(recovery.hasPending('enso-cursor-rec')).toBe(false);
    expect(sentPrompts[1]).toContain(
      '<context_recovery from_harness="agy" to_harness="cursorSdk" attempt="2">'
    );

    // Turn 3 resumes the newly persisted native agentId without injecting recovery block
    const third = await bridge.runTurn({
      messages: [
        ...baseMessages,
        { role: 'assistant', content: 'reply-2' },
        { role: 'user', content: 'next turn' },
      ],
      modelId: 'claude-4-sonnet',
      providerId: 'cursor',
      apiKey: 'key-1',
      onText: () => {},
      onThinking: () => {},
      onTool: () => {},
    });
    expect(third.stopReason).toBe('stop');
    expect(resumedAgents).toEqual(['cursor-recovered-2']);
    expect(sentPrompts[2]).not.toContain('<context_recovery');
  });
});
