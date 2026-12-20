import type { Api, ClassifierModel, Model } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { SpawnModelConfig } from '@shared/types/agent';
import { describe, expect, it, vi } from 'vitest';
import {
  type AutoThinkingClassifierSource,
  type AutoThinkingLevel,
  type AutoThinkingSessionState,
  clampAutoThinkingForModel,
  classifyAutoThinking,
  createAutoThinkingExtension,
  parseAutoThinkingReply,
  pickAutoThinkingFromProbabilities,
  trimAutoThinkingInput,
} from './autoThinking';

const fakeJudgeModel = {
  id: 'fast-judge',
  name: 'Fast Judge',
  provider: 'openai',
  api: 'openai-completions',
  reasoning: false,
} as unknown as Model<Api>;

const fakeClassifierModel = {
  id: 'jev-1.16',
  name: 'Jev 1.16',
  provider: 'jev',
  type: 'classifier',
} as unknown as ClassifierModel<never>;

const judgeSpawnConfig: SpawnModelConfig = {
  settingsProviderId: 'p1',
  modelId: 'fast-judge',
  api: 'openai-completions',
  apiKey: 'test-key',
  baseUrl: 'https://example.test/v1',
};

describe('autoThinking pure helpers', () => {
  it('truncates long prompts to head 4000 + tail 2000 chars', () => {
    expect(trimAutoThinkingInput('  hello world  ')).toBe('hello world');
    const long = `${'A'.repeat(4500)}${'B'.repeat(3000)}`;
    const trimmed = trimAutoThinkingInput(long);
    expect(trimmed.startsWith('A'.repeat(4000))).toBe(true);
    expect(trimmed.endsWith('B'.repeat(2000))).toBe(true);
    expect(trimmed).toContain('\n...\n');
  });

  it('parses judge replies and matches xhigh before high', () => {
    expect(parseAutoThinkingReply('low')).toBe('low');
    expect(parseAutoThinkingReply('  MEDIUM  ')).toBe('medium');
    expect(parseAutoThinkingReply('Effort: high')).toBe('high');
    expect(parseAutoThinkingReply('xhigh')).toBe('xhigh');
    expect(parseAutoThinkingReply('XHIGH.')).toBe('xhigh');
    expect(parseAutoThinkingReply('unknown')).toBeUndefined();
  });

  it('picks highest valid probability from classifier output', () => {
    expect(
      pickAutoThinkingFromProbabilities({ low: 0.1, medium: 0.2, high: 0.65, xhigh: 0.05 })
    ).toBe('high');
    expect(pickAutoThinkingFromProbabilities({ max: 0.99, low: 0.3 })).toBe('low');
    expect(pickAutoThinkingFromProbabilities({ low: 0, medium: Number.NaN })).toBeUndefined();
  });

  it('clamps levels to model capabilities while preserving virtual models', () => {
    expect(clampAutoThinkingForModel('xhigh', { reasoning: true })).toBe('high');
    expect(
      clampAutoThinkingForModel('xhigh', {
        reasoning: true,
        thinkingLevelMap: { xhigh: 'xhigh' },
      })
    ).toBe('xhigh');
    expect(clampAutoThinkingForModel('xhigh', { reasoning: true, api: 'pi-virtual' })).toBe(
      'xhigh'
    );
  });
});

describe('classifyAutoThinking', () => {
  it('uses runtime.classify for dedicated classifier providers', async () => {
    const classify = vi.fn().mockResolvedValue({
      stopReason: 'stop',
      answers: {
        effort: {
          type: 'choice',
          probabilities: { low: 0.05, medium: 0.15, high: 0.7, xhigh: 0.1 },
        },
      },
    });
    const runtime = {
      getModelsOfType: vi.fn().mockReturnValue([fakeClassifierModel]),
      classify,
    } as unknown as ModelRuntime;

    const level = await classifyAutoThinking({
      runtime,
      source: {
        classifier: { provider: 'jev', modelId: 'jev-1.16', apiKey: 'k' },
        timeoutMs: 4000,
      },
      resolveModel: vi.fn(),
      input: 'Refactor the distributed lock manager',
      signal: new AbortController().signal,
    });
    expect(level).toBe('high');
    expect(classify).toHaveBeenCalledTimes(1);
  });

  it('uses runtime.completeSimple for ordinary judge models and forwards auxiliary reasoning', async () => {
    const completeSimple = vi.fn().mockResolvedValue({
      stopReason: 'stop',
      content: [{ type: 'text', text: 'xhigh' }],
    });
    const runtime = { completeSimple } as unknown as ModelRuntime;

    const level = await classifyAutoThinking({
      runtime,
      source: {
        model: { ...judgeSpawnConfig, reasoning: 'on', thinkingLevel: 'low' },
        timeoutMs: 4000,
      },
      resolveModel: vi.fn().mockResolvedValue(fakeJudgeModel),
      input: 'Find the race condition across three processes',
      signal: new AbortController().signal,
    });

    expect(level).toBe('xhigh');
    expect(completeSimple).toHaveBeenCalledWith(
      fakeJudgeModel,
      expect.anything(),
      expect.objectContaining({ maxTokens: 1024, reasoning: 'low' })
    );
  });
});

describe('createAutoThinkingExtension', () => {
  function setupExtension(options: {
    state: AutoThinkingSessionState;
    classifier?: AutoThinkingClassifierSource;
    classify?: (
      source: AutoThinkingClassifierSource,
      input: string,
      signal: AbortSignal
    ) => Promise<AutoThinkingLevel | undefined>;
    initialLevel?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  }) {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    let currentLevel = options.initialLevel ?? 'medium';
    const setThinkingLevel = vi.fn((next: typeof currentLevel) => {
      currentLevel = next;
    });
    const onResolved = vi.fn();
    const classify =
      options.classify ??
      vi.fn<
        (
          source: AutoThinkingClassifierSource,
          input: string,
          signal: AbortSignal
        ) => Promise<AutoThinkingLevel | undefined>
      >(() => Promise.resolve('high'));

    const ext = createAutoThinkingExtension({
      getState: () => options.state,
      getClassifier: () => options.classifier,
      classify,
      onResolved,
    });

    const api = {
      on: (eventName: string, fn: (event: unknown, ctx: unknown) => unknown) => {
        handlers.set(eventName, fn);
      },
      getThinkingLevel: () => currentLevel,
      setThinkingLevel,
    } as never;
    if (typeof ext === 'function') ext(api);
    else ext.factory(api);

    return {
      run: async (event: unknown, ctx: unknown) => {
        await handlers.get('before_agent_start')?.(event, ctx);
      },
      runInput: async (event: unknown) => {
        await handlers.get('input')?.(event, undefined);
      },
      setThinkingLevel,
      onResolved,
      classify,
      getCurrentLevel: () => currentLevel,
    };
  }

  const classifierSource: AutoThinkingClassifierSource = {
    model: judgeSpawnConfig,
    timeoutMs: 4000,
  };

  it('classifies user turns, clamps to model support, and emits resolved level', async () => {
    const state: AutoThinkingSessionState = { mode: 'auto', lastResolved: 'medium' };
    const classify = vi.fn().mockResolvedValue('xhigh');
    const { run, setThinkingLevel, onResolved } = setupExtension({
      state,
      classifier: classifierSource,
      classify,
      initialLevel: 'medium',
    });

    await run(
      { type: 'before_agent_start', messageType: 'user', prompt: 'Design a consensus protocol' },
      { model: { reasoning: true } }
    );

    expect(classify).toHaveBeenCalledTimes(1);
    expect(setThinkingLevel).toHaveBeenCalledWith('high');
    expect(state.lastResolved).toBe('high');
    expect(onResolved).toHaveBeenCalledWith('high');
  });

  it('skips non-user turns, fixed mode, and non-reasoning models', async () => {
    const state: AutoThinkingSessionState = { mode: 'auto', lastResolved: 'medium' };
    const classify = vi.fn().mockResolvedValue('high');
    const { run, setThinkingLevel, onResolved } = setupExtension({
      state,
      classifier: classifierSource,
      classify,
    });

    await run(
      { type: 'before_agent_start', messageType: 'custom', message: {} },
      { model: { reasoning: true } }
    );
    await run(
      { type: 'before_agent_start', messageType: 'user', prompt: 'hi' },
      { model: { reasoning: false } }
    );
    state.mode = 'fixed';
    await run(
      { type: 'before_agent_start', messageType: 'user', prompt: 'hi' },
      { model: { reasoning: true } }
    );

    expect(classify).not.toHaveBeenCalled();
    expect(setThinkingLevel).not.toHaveBeenCalled();
    expect(onResolved).not.toHaveBeenCalled();
  });

  it('reuses the previous resolved level when classification fails or classifier is missing', async () => {
    const state: AutoThinkingSessionState = { mode: 'auto', lastResolved: 'high' };
    const classify = vi.fn().mockRejectedValue(new Error('timeout'));
    const { run, setThinkingLevel, onResolved } = setupExtension({
      state,
      classifier: classifierSource,
      classify,
      initialLevel: 'high',
    });

    await run(
      { type: 'before_agent_start', messageType: 'user', prompt: 'Fix build' },
      { model: { reasoning: true } }
    );

    // 档位未变时不重复调 setThinkingLevel，避免多余记录
    expect(setThinkingLevel).not.toHaveBeenCalled();
    expect(state.lastResolved).toBe('high');
    expect(onResolved).toHaveBeenCalledWith('high');
  });

  it('ignores extension-sourced prompts such as notifications and internal retries', async () => {
    const state: AutoThinkingSessionState = { mode: 'auto', lastResolved: 'high' };
    const classify = vi.fn().mockResolvedValue('low');
    const { run, runInput, setThinkingLevel, onResolved } = setupExtension({
      state,
      classifier: classifierSource,
      classify,
      initialLevel: 'high',
    });

    await runInput({
      type: 'input',
      text: '<agent-notification>background task finished</agent-notification>',
      source: 'extension',
    });
    await run(
      {
        type: 'before_agent_start',
        messageType: 'user',
        prompt: '<agent-notification>background task finished</agent-notification>',
      },
      { model: { reasoning: true } }
    );

    expect(classify).not.toHaveBeenCalled();
    expect(setThinkingLevel).not.toHaveBeenCalled();
    expect(onResolved).not.toHaveBeenCalled();
    expect(state.lastResolved).toBe('high');

    await runInput({ type: 'input', text: 'Fix the build', source: 'interactive' });
    await run(
      { type: 'before_agent_start', messageType: 'user', prompt: 'Fix the build' },
      { model: { reasoning: true } }
    );

    expect(classify).toHaveBeenCalledTimes(1);
    expect(state.lastResolved).toBe('low');
  });

  it('falls back when classification exceeds the timeout even if it ignores abort', async () => {
    const state: AutoThinkingSessionState = { mode: 'auto', lastResolved: 'medium' };
    const classify = vi.fn(
      () =>
        new Promise<AutoThinkingLevel>((resolve) => setTimeout(() => resolve('high'), 120))
    );
    const { run, setThinkingLevel, onResolved } = setupExtension({
      state,
      classifier: { ...classifierSource, timeoutMs: 30 },
      classify,
      initialLevel: 'medium',
    });

    await run(
      { type: 'before_agent_start', messageType: 'user', prompt: 'Design a consensus protocol' },
      { model: { reasoning: true } }
    );

    expect(state.lastResolved).toBe('medium');
    expect(setThinkingLevel).not.toHaveBeenCalled();
    expect(onResolved).toHaveBeenCalledWith('medium');
  });
});
