import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Observation, Reflection } from './vendor/session-ledger/index.js';
import {
  OM_OBSERVATIONS_RECORDED,
  OM_REFLECTIONS_RECORDED,
} from './vendor/session-ledger/index.js';

const mocks = vi.hoisted(() => ({ runObserver: vi.fn(), runReflector: vi.fn() }));
vi.mock('./vendor/agents/observer/agent.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runObserver: mocks.runObserver,
}));
vi.mock('./vendor/agents/reflector/agent.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runReflector: mocks.runReflector,
}));

const { cancelContinuousMemory, createContinuousMemoryFactory } = await import('./extension');
const { resolveWorkerStreamSimple } = await import('./vendor/agents/worker-stream.js');

type Handler = (event: unknown, ctx: unknown) => unknown;
type Appended = { customType: string; data: unknown };

const FAKE_PAT = 'ghp_FAKE0123456789fake0123456789FAKE01';
const FAKE_PEM_BODY = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUFAKEFAKEFAKE0000000000';
const FAKE_PEM = `-----BEGIN OPENSSH PRIVATE KEY-----\n${FAKE_PEM_BODY}\n-----END OPENSSH PRIVATE KEY-----`;

let agentDir: string;
let cwd: string;
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), 'om-consolidation-agent-'));
  cwd = mkdtempSync(join(tmpdir(), 'om-consolidation-cwd-'));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  mocks.runObserver.mockReset();
  mocks.runReflector.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

function observation(content: string): Observation {
  return {
    id: 'aaaaaaaaaaaa',
    content,
    timestamp: '2026-12-10 10:00',
    relevance: 'high',
    sourceEntryIds: ['u1'],
    tokenCount: 20,
  };
}

/** 一个会话：估算 token 足够让 observer（和可选的 reflector）到点；落盘的条目回写进分支 */
function session(estimatedTokens: number) {
  const branch: unknown[] = [
    {
      type: 'message',
      id: 'u1',
      message: { role: 'user', content: 'x'.repeat(estimatedTokens * 4), timestamp: 1 },
    },
  ];
  const appended: Appended[] = [];
  const handlers = new Map<string, Handler>();
  createContinuousMemoryFactory()({
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerTool: () => undefined,
    appendEntry: (customType: string, data: unknown) => {
      appended.push({ customType, data });
      branch.push({ type: 'custom', id: `om-${appended.length}`, customType, data });
    },
  } as never);
  const providerSignals: (AbortSignal | undefined)[] = [];
  const model = { provider: 'fake', api: 'fake-api', id: 'fake-model', contextWindow: 200_000 };
  const sessionManager = { getBranch: () => branch, getSessionId: () => 'fake-session' };
  const ctx = {
    cwd,
    hasUI: false,
    model,
    sessionManager,
    modelRegistry: {
      find: () => undefined,
      isUsingOAuth: () => false,
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'fake-api-key' }),
      streamSimple: (_model: unknown, _context: unknown, options?: { signal?: AbortSignal }) => {
        providerSignals.push(options?.signal);
        return {};
      },
    },
  };
  const turnEnd = () => handlers.get('turn_end')?.({}, ctx);
  return { appended, sessionManager, providerSignals, turnEnd };
}

/** 观察者替身：照真实 worker 的方式经 modelRegistry 发起一次模型请求，再等测试放行 */
function observerThatWaits() {
  let release: (observations: Observation[]) => void = () => undefined;
  mocks.runObserver.mockImplementationOnce(
    async (args: { model: never; modelRegistry: never }) =>
      await new Promise<Observation[]>((resolve) => {
        resolveWorkerStreamSimple(args.model, args.modelRegistry)(args.model, {} as never, {});
        release = resolve;
      })
  );
  return (observations: Observation[]) => release(observations);
}

describe('continuous memory 落盘脱敏', () => {
  it('observations 与 reflections 写入会话前去掉密钥，其余字段不动', async () => {
    const { appended, turnEnd } = session(25_000);
    mocks.runObserver.mockResolvedValueOnce([
      observation(`用户给了部署 token ${FAKE_PAT}，并贴了私钥\n${FAKE_PEM}`),
    ]);
    const reflection: Reflection = {
      id: 'bbbbbbbbbbbb',
      content: `部署依赖 ${FAKE_PAT}`,
      supportingObservationIds: ['aaaaaaaaaaaa'],
      tokenCount: 10,
    };
    mocks.runReflector.mockResolvedValueOnce([reflection]);

    turnEnd();
    await vi.waitFor(() => expect(appended).toHaveLength(2));

    expect(appended.map((entry) => entry.customType)).toEqual([
      OM_OBSERVATIONS_RECORDED,
      OM_REFLECTIONS_RECORDED,
    ]);
    const written = JSON.stringify(appended);
    expect(written).not.toContain(FAKE_PAT);
    expect(written).not.toContain(FAKE_PEM_BODY);
    const [first, second] = appended as [Appended, Appended];
    const [recorded] = (first.data as { observations: Observation[] }).observations;
    expect(recorded).toMatchObject({
      id: 'aaaaaaaaaaaa',
      sourceEntryIds: ['u1'],
      relevance: 'high',
    });
    expect(recorded?.content).toContain('用户给了部署 token [REDACTED]');
    const [reflected] = (second.data as { reflections: Reflection[] }).reflections;
    expect(reflected).toEqual({ ...reflection, content: '部署依赖 [REDACTED]' });
  });
});

describe('cancelContinuousMemory', () => {
  it('中止在途整理：模型请求收到中止信号，之后不写入会话；下一轮照常整理', async () => {
    const { appended, sessionManager, providerSignals, turnEnd } = session(12_000);
    const release = observerThatWaits();

    turnEnd();
    await vi.waitFor(() => expect(providerSignals).toHaveLength(1));
    expect(providerSignals[0]?.aborted).toBe(false);

    cancelContinuousMemory(sessionManager);
    expect(providerSignals[0]?.aborted).toBe(true);
    release([observation('中止前模型已经吐出来的观察')]);

    // 第二次 turn_end 能启动新一轮，说明上一轮已经收尾；它不能写下任何东西
    mocks.runObserver.mockResolvedValue([observation('下一轮的观察')]);
    await vi.waitFor(() => {
      turnEnd();
      expect(mocks.runObserver).toHaveBeenCalledTimes(2);
    });
    await vi.waitFor(() => expect(appended).toHaveLength(1));
    expect(JSON.stringify(appended)).not.toContain('中止前');
    expect(JSON.stringify(appended)).toContain('下一轮的观察');
  });

  it('没有在途整理时调用是无害的', () => {
    const { sessionManager } = session(10);
    expect(() => cancelContinuousMemory(sessionManager)).not.toThrow();
    expect(() => cancelContinuousMemory({})).not.toThrow();
  });
});
