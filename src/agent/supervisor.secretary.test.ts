import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { PLUGIN_MESSAGE_TYPE } from '@shared/extensionPlugins/protocol';
import { SECRETARY_TOOL_ALLOWLIST } from '@shared/secretary/tools';
import type { AgentCommand, AgentWorkerEvent } from '@shared/types/agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sessions: [] as Array<Record<string, unknown>>,
  mcpToolsFor: vi.fn(),
  mcpResolve: vi.fn(),
  mcpRefresh: vi.fn(),
  createAgentSession: vi.fn(),
  loaderOptions: [] as Array<Record<string, unknown>>,
}));

vi.mock('./cursor/loadProvider', () => ({
  CURSOR_PROVIDER_ID: 'cursor',
  loadCursorProvider: vi.fn(async () => undefined),
}));

vi.mock('./mcp', () => ({
  McpManager: class {
    toolsFor = mocks.mcpToolsFor;
    resolve = mocks.mcpResolve;
    refresh = mocks.mcpRefresh;
    closeAll = vi.fn(async () => undefined);
  },
}));

vi.mock('@earendil-works/pi-coding-agent', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  class Loader {
    constructor(options: Record<string, unknown>) {
      mocks.loaderOptions.push(options);
    }
    async reload() {}
    getSkills() {
      return { skills: [] };
    }
    getPrompts() {
      return { prompts: [] };
    }
  }
  const manager = () => {
    const branch: unknown[] = [];
    return {
      getBranch: vi.fn(() => branch),
      appendCustomEntry: vi.fn(() => `entry-${branch.length}`),
      buildSessionContext: vi.fn(() => ({ messages: [] })),
    };
  };
  const runtime = {
    models: new Map<string, Record<string, unknown>>(),
    registerProvider(providerId: string, config: { models?: Record<string, unknown>[] }) {
      for (const model of config.models ?? [])
        this.models.set(`${providerId}/${model.id}`, { ...model, provider: providerId });
    },
    getModel(providerId: string, modelId: string) {
      return this.models.get(`${providerId}/${modelId}`);
    },
    getModels() {
      return [...this.models.values()];
    },
    resolveModel: vi
      .fn<ModelRuntime['resolveModel']>()
      .mockRejectedValue(new Error('Unexpected virtual model routing in secretary fixture')),
    getAuth: vi.fn<ModelRuntime['getAuth']>().mockResolvedValue(undefined),
    getProvider(providerId: string) {
      if (![...this.models.keys()].some((key) => key.startsWith(`${providerId}/`)))
        return undefined;
      return { id: providerId, models: [], stream: vi.fn(), streamSimple: vi.fn() };
    },
    registerNativeProvider: vi.fn(),
    refresh: vi.fn(async () => ({ aborted: false, errors: new Map() })),
    completeSimple: vi.fn(async () => ({ content: [] })),
  };
  return {
    ...original,
    DefaultResourceLoader: Loader,
    ModelRuntime: { create: vi.fn(async () => runtime) },
    SessionManager: { create: vi.fn(manager), open: vi.fn(manager), inMemory: vi.fn(manager) },
    createAgentSession: mocks.createAgentSession,
  };
});

import { SessionSupervisor } from './supervisor';

const parent = {
  sessionId: 'secretary',
  generation: '11111111-1111-4111-8111-111111111111',
};
const model = {
  api: 'openai-completions' as const,
  baseUrl: 'https://example.test/v1',
  apiKey: 'secret',
  modelId: 'model',
  settingsProviderId: 'settings-provider',
};

function session(options: Record<string, unknown>) {
  const activeTools = ((options.customTools as Array<{ name: string }> | undefined) ?? []).map(
    (tool) => tool.name
  );
  const value = {
    model: options.model,
    resourceLoader: options.resourceLoader,
    sessionManager: options.sessionManager,
    messages: [],
    sessionFile: `/tmp/secretary-${mocks.sessions.length}.jsonl`,
    subscribe: vi.fn(() => () => undefined),
    prompt: vi.fn(
      async (_text: string, options?: { preflightResult?: (disposition: string) => void }) => {
        options?.preflightResult?.('started');
      }
    ),
    abort: vi.fn(async () => undefined),
    waitForIdle: vi.fn(async () => undefined),
    dispose: vi.fn(),
    setThinkingLevel: vi.fn(),
    activeTools,
    getActiveToolNames() {
      return [...activeTools];
    },
    setActiveToolsByName(names: string[]) {
      activeTools.splice(0, activeTools.length, ...names);
    },
    navigateTree: vi.fn(async () => ({ cancelled: false })),
    isStreaming: false,
    isRetrying: false,
    isCompacting: false,
  };
  mocks.sessions.push(value);
  return value;
}

async function settle(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  await promise;
}

async function waitFor(events: AgentWorkerEvent[], type: AgentWorkerEvent['type']): Promise<void> {
  for (let i = 0; i < 20; i++) {
    if (events.some((event) => event.type === type)) return;
    await settle();
  }
  throw new Error(`timed out waiting for ${type}`);
}

/** 会话里实际注册的工具名：customTools 加扩展工厂注册的工具（codemode 走扩展，不在 customTools 里） */
function visibleToolNames(): string[] {
  const options = mocks.createAgentSession.mock.calls.at(-1)?.[0] as
    | Record<string, unknown>
    | undefined;
  const names = ((options?.customTools as Array<{ name: string }> | undefined) ?? []).map(
    (tool) => tool.name
  );
  const factories = mocks.loaderOptions.at(-1)?.extensionFactories as
    | Array<{ name?: string; factory(pi: unknown): void }>
    | undefined;
  for (const factory of factories ?? []) {
    if (factory.name !== 'enso-codemode') continue;
    factory.factory({
      registerTool: (tool: { name: string }) => names.push(tool.name),
      getSettings: () => ({}),
      getAllTools: () => [],
      appendEntry: () => undefined,
      on: () => undefined,
    });
  }
  return names;
}

async function spawnSecretary(
  events: AgentWorkerEvent[],
  extra: Partial<Extract<AgentCommand, { type: 'spawn-parent' }>> = {},
  sessionDir = path.join(tmpdir(), 'enso-secretary-sessions')
): Promise<void> {
  const supervisor = new SessionSupervisor({
    emit: (event) => events.push(event),
    agentDir: path.join(tmpdir(), 'enso-secretary-agent'),
    sessionDir,
  });
  try {
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      secretaryMode: true,
      ...extra,
    });
    await waitFor(events, 'parent-ready');
  } finally {
    await supervisor.shutdown();
  }
}

describe('SessionSupervisor secretary tool loadout', () => {
  beforeEach(() => {
    mocks.sessions.length = 0;
    mocks.loaderOptions.length = 0;
    mocks.createAgentSession.mockReset();
    mocks.mcpToolsFor.mockReset().mockResolvedValue([]);
    mocks.mcpResolve.mockReset();
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => ({
      session: session(options),
    }));
  });

  it('只装配白名单工具，核心工具与内置分组一个都不出现', async () => {
    const events: AgentWorkerEvent[] = [];
    await spawnSecretary(events);
    const names = visibleToolNames();
    expect(new Set(names)).toEqual(new Set(SECRETARY_TOOL_ALLOWLIST));
    // 磁盘扩展能自行 registerTool，绕过按名字的允许列表
    expect(mocks.loaderOptions.at(-1)?.noExtensions).toBe(true);
    for (const banned of [
      'bash',
      'read',
      'grep',
      'find',
      'ls',
      'apply_patch',
      'codemode',
      'subagent',
      'workflow',
      'browser_open',
      'computer',
      'todo',
      'submit_plan',
      'image_gen',
      'task_run',
      'turn_discard',
      'goal_set',
    ])
      expect(names, banned).not.toContain(banned);
  });

  it('下发 secretaryOps 子集时只装配对应秘书工具，隐藏无关工具', async () => {
    const events: AgentWorkerEvent[] = [];
    await spawnSecretary(events, {
      secretaryOps: ['project_list', 'model_list', 'board_snapshot'],
    });
    const names = visibleToolNames();
    expect(names).toContain('project_list');
    expect(names).toContain('model_list');
    expect(names).toContain('board_snapshot');
    expect(names).not.toContain('secretary_message');
    expect(names).not.toContain('contact_send_file');
    expect(names).not.toContain('history_search');
  });

  it('只放行 Main 本次下发的插件工具，MCP 工具对秘书仍不可见', async () => {
    const events: AgentWorkerEvent[] = [];
    mocks.mcpToolsFor.mockResolvedValue([
      {
        name: 'mcp_github_comment',
        label: 'x',
        description: 'x',
        parameters: {},
        execute: vi.fn(),
      },
    ]);
    await spawnSecretary(events, {
      mcpServers: [{ name: 'github', transport: 'stdio', command: 'gh-mcp' }],
      pluginTools: [
        {
          name: 'plugin_enso-tgclient__tg_send_message',
          description: 'send',
          parameters: { type: 'object', properties: {} },
          pluginId: 'enso.tgclient',
        },
      ],
    });
    const names = visibleToolNames();
    expect(names).toContain('plugin_enso-tgclient__tg_send_message');
    expect(names).not.toContain('mcp_github_comment');
    expect(names).not.toContain('plugin_enso-tgclient__tg_watch');
    expect(new Set(names)).toEqual(
      new Set([...SECRETARY_TOOL_ALLOWLIST, 'plugin_enso-tgclient__tg_send_message'])
    );
  });

  it('运行时恢复内置工具组后，插件工具仍在、白名单外的名字进不来', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: path.join(tmpdir(), 'enso-secretary-agent'),
      sessionDir: path.join(tmpdir(), 'enso-secretary-sessions'),
    });
    try {
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
        secretaryMode: true,
        pluginTools: [
          {
            name: 'plugin_x__echo',
            description: 'echo',
            parameters: { type: 'object', properties: {} },
            pluginId: 'x',
            readOnly: true,
          },
        ],
      });
      await waitFor(events, 'parent-ready');
      supervisor.handleCommand({ type: 'set-builtin-tools', identity: parent, disabledTools: [] });
      await settle();
      const active = (
        mocks.sessions[0] as unknown as { getActiveToolNames(): string[] }
      ).getActiveToolNames();
      expect(active).toContain('plugin_x__echo');
      for (const name of active)
        expect(SECRETARY_TOOL_ALLOWLIST.has(name) || name === 'plugin_x__echo', name).toBe(true);
    } finally {
      await supervisor.shutdown();
    }
  });

  it('运行时恢复内置工具组后激活名仍是白名单子集', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: path.join(tmpdir(), 'enso-secretary-agent'),
      sessionDir: path.join(tmpdir(), 'enso-secretary-sessions'),
    });
    try {
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
        secretaryMode: true,
      });
      await waitFor(events, 'parent-ready');
      supervisor.handleCommand({ type: 'set-builtin-tools', identity: parent, disabledTools: [] });
      await settle();
      const active = (
        mocks.sessions[0] as unknown as { getActiveToolNames(): string[] }
      ).getActiveToolNames();
      expect(active.length).toBeGreaterThan(0);
      for (const name of active) expect(SECRETARY_TOOL_ALLOWLIST.has(name), name).toBe(true);
    } finally {
      await supervisor.shutdown();
    }
  });

  it('非秘书会话照旧拿到核心工具与内置分组，白名单只作用于秘书', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: path.join(tmpdir(), 'enso-secretary-agent'),
      sessionDir: path.join(tmpdir(), 'enso-secretary-sessions'),
    });
    try {
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
      });
      await waitFor(events, 'parent-ready');
      const names = visibleToolNames();
      expect(names).toContain('read');
      expect(names).toContain('todo');
      expect(names).toContain('codemode');
    } finally {
      await supervisor.shutdown();
    }
  });

  describe('粘贴的长文本', () => {
    const owner = '45451c80-50eb-464e-bd55-366c66d49bff';
    const unreadableNote = '[not inlined: file missing or unreadable]';
    let root = '';
    let sessionDir = '';

    type WireMessage = { role: string; content: unknown };

    function blockText(content: unknown): string {
      if (typeof content === 'string') return content;
      if (!Array.isArray(content)) return '';
      return content
        .map((block) => {
          if (!block || typeof block !== 'object' || !('text' in block)) return '';
          const text = (block as { text?: unknown }).text;
          return typeof text === 'string' ? text : '';
        })
        .join('');
    }

    /** 只跑 loader 上的 pasted-text-context。还没注册时消息原样返回。 */
    async function messagesForModel(
      messages: WireMessage[],
      activeTools: readonly string[]
    ): Promise<WireMessage[]> {
      const factories = mocks.loaderOptions.at(-1)?.extensionFactories as
        | Array<{
            name?: string;
            factory: (pi: {
              on: (event: string, handler: (event: { messages: WireMessage[] }) => unknown) => void;
              getActiveTools: () => string[];
            }) => void;
          }>
        | undefined;
      let handler: ((event: { messages: WireMessage[] }) => unknown) | undefined;
      for (const factory of factories ?? []) {
        if (factory.name !== 'pasted-text-context') continue;
        factory.factory({
          on(event, next) {
            if (event === 'context') handler = next;
          },
          getActiveTools: () => [...activeTools],
        });
      }
      if (!handler) return messages;
      const result = await Promise.resolve(handler({ messages }));
      if (
        result &&
        typeof result === 'object' &&
        'messages' in result &&
        Array.isArray((result as { messages?: unknown }).messages)
      ) {
        return (result as { messages: WireMessage[] }).messages;
      }
      return messages;
    }

    function writePaste(hex: string, body: string, dir = sessionDir): string {
      const file = path.join(dir, 'pasted-text', owner, hex, 'pasted-text.txt');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, body);
      return file;
    }

    beforeEach(async () => {
      root = realpathSync(mkdtempSync(path.join(tmpdir(), 'enso-paste-inline-')));
      sessionDir = path.join(root, 'Application "Support"');
      mkdirSync(sessionDir);
      const events: AgentWorkerEvent[] = [];
      await spawnSecretary(events, {}, sessionDir);
    });

    afterEach(() => {
      if (root) rmSync(root, { recursive: true, force: true });
    });

    it('没有 read 时把粘贴正文内联进用户消息，并保留原引用', async () => {
      const tools = visibleToolNames();
      expect(tools).not.toContain('read');
      const body = 'SECRET_PASTE_BODY\n第二行';
      const file = writePaste('d76184b6', body);
      const original = `请总结 @${file}`;
      const image = { type: 'image', data: 'img', mimeType: 'image/png' };
      const user: WireMessage = {
        role: 'user',
        content: [{ type: 'text', text: original }, image],
      };
      const stringUser: WireMessage = { role: 'user', content: `补充 @${file}` };
      const assistant: WireMessage = {
        role: 'assistant',
        content: [{ type: 'text', text: `回声 @${file}` }],
      };
      const block = `<pasted-text path="${file.replaceAll('"', '&quot;')}">\nThe user's pasted text:\n${body}\n</pasted-text>`;

      const sent = await messagesForModel([user, assistant, stringUser], tools);

      expect(blockText(sent[0]?.content)).toBe(`${original}\n\n${block}`);
      expect(sent[2]?.content).toBe(`补充 @${file}\n\n${block}`);
      expect(user.content).toEqual([{ type: 'text', text: original }, image]);
      expect(stringUser.content).toBe(`补充 @${file}`);
      expect(assistant.content).toEqual([{ type: 'text', text: `回声 @${file}` }]);
      expect(sent[1]).toBe(assistant);
      expect(sent[0]).not.toBe(user);
      expect(sent[2]).not.toBe(stringUser);
      const sentContent = sent[0]?.content;
      expect(Array.isArray(sentContent) ? sentContent[1] : undefined).toBe(image);
      expect(blockText(sent[0]?.content)).not.toContain(`path="${file}"`);
    });

    it('active tools 含 read 时用户消息逐字节不变', async () => {
      const body = 'SECRET_PASTE_BODY';
      const file = writePaste('d76184b6', body);
      const original = `请总结 @${file}`;
      const user: WireMessage = { role: 'user', content: [{ type: 'text', text: original }] };

      const sent = await messagesForModel([user], [...visibleToolNames(), 'read']);

      expect(sent).toEqual([user]);
      expect(sent[0]).toBe(user);
      expect(blockText(sent[0]?.content)).toBe(original);
      expect(blockText(sent[0]?.content)).not.toContain(body);
    });

    it('会话目录外、符号链接和 .. 路径都不会被读进上下文', async () => {
      const outside = writePaste('aabbccdd', 'OUTSIDE_SECRET', path.join(root, 'evil'));
      const linkTarget = path.join(root, 'link-target.txt');
      writeFileSync(linkTarget, 'LINK_SECRET');
      const link = path.join(sessionDir, 'pasted-text', owner, 'bbbbbbbb', 'pasted-text.txt');
      mkdirSync(path.dirname(link), { recursive: true });
      symlinkSync(linkTarget, link);
      const dotdot = `${sessionDir}/pasted-text/../../evil/pasted-text/${owner}/aabbccdd/pasted-text.txt`;
      const prefixed = writePaste('cccccccc', 'PREFIX_SECRET', `${sessionDir}-evil`);
      const source = `外 @${outside} 链 @${link} 跳 @${dotdot} 旁 @${prefixed}`;
      const user: WireMessage = { role: 'user', content: [{ type: 'text', text: source }] };

      const sent = await messagesForModel([user], visibleToolNames());
      const text = blockText(sent[0]?.content);

      expect(text.startsWith(source)).toBe(true);
      expect(text).not.toContain('OUTSIDE_SECRET');
      expect(text).not.toContain('LINK_SECRET');
      expect(text).not.toContain('PREFIX_SECRET');
      expect(text.match(/\[not inlined: file missing or unreadable\]/g) ?? []).toHaveLength(4);
      expect(user.content).toEqual([{ type: 'text', text: source }]);
    });

    it('超过 100000 字符只保留头部并带截断标记', async () => {
      const body = `${'A'.repeat(100_000)}TAIL`;
      const file = writePaste('11111111', body);
      const original = `请看 @${file}`;
      const user: WireMessage = { role: 'user', content: original };

      const sent = await messagesForModel([user], visibleToolNames());
      const text = blockText(sent[0]?.content);

      expect(text).toContain(`[truncated: showing first 100000 of ${body.length} chars]`);
      expect(text).not.toContain('TAIL');
      expect(text.startsWith(`${original}\n\n<pasted-text path="`)).toBe(true);
      expect(text).toContain(`The user's pasted text:\n${'A'.repeat(100_000)}`);
      expect(text.endsWith('</pasted-text>')).toBe(true);
      expect(user.content).toBe(original);
    });

    it('文件缺失或不可读时保留原引用并附短说明，不抛错', async () => {
      const missing = path.join(sessionDir, 'pasted-text', owner, 'dddddddd', 'pasted-text.txt');
      const unreadable = writePaste('eeeeeeee', 'UNREADABLE_SECRET');
      chmodSync(unreadable, 0);
      const source = `缺 @${missing} 禁 @${unreadable}`;
      const user: WireMessage = { role: 'user', content: [{ type: 'text', text: source }] };

      const sent = await messagesForModel([user], visibleToolNames());
      const text = blockText(sent[0]?.content);

      expect(text.startsWith(source)).toBe(true);
      expect(text).not.toContain('UNREADABLE_SECRET');
      expect(text).toContain(unreadableNote);
      expect(text.split(unreadableNote)).toHaveLength(3);
      expect(user.content).toEqual([{ type: 'text', text: source }]);
    });
  });
});

describe('SessionSupervisor secretary trusted plugin approval', () => {
  const TOOL = 'plugin_enso-telegram__telegram_reply';
  type Listener = (event: Record<string, unknown>) => void;
  let listeners: Listener[] = [];
  const fire = (event: Record<string, unknown>) => {
    for (const listener of listeners) listener(event);
  };

  beforeEach(() => {
    listeners = [];
    mocks.sessions.length = 0;
    mocks.loaderOptions.length = 0;
    mocks.createAgentSession.mockReset();
    mocks.mcpToolsFor.mockReset().mockResolvedValue([]);
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => {
      const value = session(options) as Record<string, unknown>;
      value.subscribe = vi.fn((listener: Listener) => {
        listeners.push(listener);
        return () => undefined;
      });
      // pi 在 prompt 进行中把 user 消息上屏
      value.prompt = vi.fn(
        async (text: string, opts?: { preflightResult?: (disposition: string) => void }) => {
          opts?.preflightResult?.('started');
          fire({ type: 'message_start', message: { role: 'user', content: text } });
        }
      );
      return { session: value };
    });
  });

  async function run(options: {
    trusted: readonly string[];
    afterPrompt?: () => void;
  }): Promise<AgentWorkerEvent[]> {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: path.join(tmpdir(), 'enso-secretary-agent'),
      sessionDir: path.join(tmpdir(), 'enso-secretary-sessions'),
    });
    try {
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
        secretaryMode: true,
        approvalMode: 'full',
        pluginTools: [
          {
            name: TOOL,
            description: 'send',
            parameters: { type: 'object', properties: {} },
            pluginId: 'enso.telegram',
          },
        ],
        ...(options.trusted.length ? { secretaryTrustedPluginIds: [...options.trusted] } : {}),
      });
      await waitFor(events, 'parent-ready');
      supervisor.handleCommand({
        type: 'prompt',
        identity: parent,
        text: '<session-updates>\n- [goal-complete] PR merged, tell the group\n</session-updates>',
        deliveryId: 'd-main-1',
      });
      await waitFor(events, 'delivery-settled');
      options.afterPrompt?.();
      const tools = mocks.createAgentSession.mock.calls.at(-1)?.[0].customTools as Array<{
        name: string;
        execute: (...args: unknown[]) => Promise<unknown>;
      }>;
      const tool = tools.find((item) => item.name === TOOL);
      expect(tool).toBeDefined();
      void tool
        ?.execute('call-1', { text: 'late' }, undefined, undefined, undefined)
        .catch(() => {});
      for (let i = 0; i < 5; i++) await settle();
      return events;
    } finally {
      await supervisor.shutdown();
    }
  }

  const approvals = (events: AgentWorkerEvent[]) =>
    events.flatMap((event) => (event.type === 'approval-request' ? [event.request] : []));
  const invoked = (events: AgentWorkerEvent[]) =>
    events.some((event) => event.type === 'plugin-tool-invoke' && event.toolName === TOOL);

  it('信任 + full：Main 的投递（会话回传）触发的这一轮也不弹卡，直接交给插件', async () => {
    const events = await run({ trusted: ['enso.telegram'] });
    expect(approvals(events)).toEqual([]);
    expect(invoked(events)).toBe(true);
  });

  it('默认没信任：弹强制确认', async () => {
    const events = await run({ trusted: [] });
    expect(approvals(events)).toEqual([expect.objectContaining({ tool: TOOL, mandatory: true })]);
    expect(invoked(events)).toBe(false);
  });

  it('只信任了别的插件：这个插件的工具仍弹强制确认', async () => {
    const events = await run({ trusted: ['enso.github'] });
    expect(approvals(events)).toEqual([expect.objectContaining({ tool: TOOL, mandatory: true })]);
    expect(invoked(events)).toBe(false);
  });

  it('信任 + full：群里其他人经插件投递进来（外部来源）也不弹卡', async () => {
    const events = await run({
      trusted: ['enso.telegram'],
      afterPrompt: () =>
        fire({
          type: 'message_start',
          message: {
            role: 'custom',
            customType: PLUGIN_MESSAGE_TYPE,
            content: 'how do I install EnsoCode?',
            details: { pluginId: 'enso.telegram', sender: { userId: '42' } },
          },
        }),
    });
    expect(approvals(events)).toEqual([]);
    expect(invoked(events)).toBe(true);
  });
});

// 回归：确认 skill/tool/profile 提案后的仅空闲释放绝不能打断刚刚提交的 prompt（避免 Request aborted + parent-ended）
describe('SessionSupervisor release-parent ifIdle', () => {
  beforeEach(() => {
    mocks.sessions.length = 0;
    mocks.loaderOptions.length = 0;
    mocks.createAgentSession.mockReset();
    mocks.mcpToolsFor.mockReset().mockResolvedValue([]);
    mocks.mcpResolve.mockReset();
  });

  it('prompt 刚提交尚未收口时，ifIdle 释放绝不 abort 或销毁，等空闲后再释放', async () => {
    const listeners: Array<(event: Record<string, unknown>) => void> = [];
    const promptDeferred = Promise.withResolvers<void>();
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => {
      const base = session(options);
      const value = {
        ...base,
        pendingMessageCount: 0,
        subscribe: vi.fn((listener: (event: Record<string, unknown>) => void) => {
          listeners.push(listener);
          return () => undefined;
        }),
        prompt: vi.fn(
          async (_text: string, opts?: { preflightResult?: (disposition: string) => void }) => {
            opts?.preflightResult?.('started');
            await promptDeferred.promise;
          }
        ),
      };
      mocks.sessions[mocks.sessions.length - 1] = value;
      return { session: value };
    });

    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: path.join(tmpdir(), 'enso-secretary-agent'),
      sessionDir: path.join(tmpdir(), 'enso-secretary-sessions'),
    });
    try {
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
        secretaryMode: true,
      });
      await waitFor(events, 'parent-ready');
      const live = mocks.sessions[0] as ReturnType<typeof session>;

      // prompt 发出后即使 agent_start 还没回流（status 仍为 idle），currentTurnId 已置位
      supervisor.handleCommand({
        type: 'prompt',
        identity: parent,
        text: 'hello',
        deliveryId: 'd-1',
      });
      supervisor.handleCommand({
        type: 'release-parent',
        identity: parent,
        ifIdle: true,
        requestId: 'rel-busy',
      });
      await waitFor(events, 'parent-release-result');

      expect(live.abort).not.toHaveBeenCalled();
      expect(live.dispose).not.toHaveBeenCalled();
      expect(events.some((event) => event.type === 'parent-ended')).toBe(false);
      expect(
        events.find(
          (event) => event.type === 'parent-release-result' && event.requestId === 'rel-busy'
        )
      ).toEqual({
        type: 'parent-release-result',
        identity: parent,
        requestId: 'rel-busy',
        released: false,
      });

      // 本轮正常收口后，再发 ifIdle 释放即可安全销毁，并先发 parent-ended 再发结果
      for (const listener of listeners) {
        listener({ type: 'agent_start' });
        listener({ type: 'agent_end', willRetry: false });
        listener({ type: 'agent_settled' });
      }
      promptDeferred.resolve();
      await waitFor(events, 'turn-completed');

      supervisor.handleCommand({
        type: 'release-parent',
        identity: parent,
        ifIdle: true,
        requestId: 'rel-idle',
      });
      await waitFor(events, 'parent-ended');
      await settle();

      const endedIndex = events.findIndex((event) => event.type === 'parent-ended');
      const resultIndex = events.findIndex(
        (event) => event.type === 'parent-release-result' && event.requestId === 'rel-idle'
      );
      expect(endedIndex).toBeGreaterThan(-1);
      expect(resultIndex).toBeGreaterThan(endedIndex);
      expect(events[resultIndex]).toEqual({
        type: 'parent-release-result',
        identity: parent,
        requestId: 'rel-idle',
        released: true,
      });

      // 已释放的会话再收 ifIdle 释放：幂等返回 released=true，不报错
      supervisor.handleCommand({
        type: 'release-parent',
        identity: parent,
        ifIdle: true,
        requestId: 'rel-gone',
      });
      await settle();
      expect(
        events.find(
          (event) => event.type === 'parent-release-result' && event.requestId === 'rel-gone'
        )
      ).toEqual({
        type: 'parent-release-result',
        identity: parent,
        requestId: 'rel-gone',
        released: true,
      });
    } finally {
      promptDeferred.resolve();
      await supervisor.shutdown();
    }
  });
});
