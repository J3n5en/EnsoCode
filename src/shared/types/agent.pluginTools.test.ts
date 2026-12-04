import { describe, expect, it } from 'vitest';
import { parseAgentCommand, parseAgentWorkerEvent } from './agent';

const parent = {
  sessionId: 'conversation-1',
  generation: '11111111-1111-4111-8111-111111111111',
} as const;
const model = {
  api: 'openai-responses',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'k',
  modelId: 'gpt',
  settingsProviderId: 'provider-entry-1',
};
const tool = {
  name: 'plugin_example-demo__lookup',
  description: '查询',
  parameters: { type: 'object' },
  pluginId: 'example.demo',
};
const spawn = (pluginTools: unknown) => ({
  type: 'spawn-parent',
  identity: parent,
  cwd: '/repo',
  model,
  pluginTools,
});

describe('插件工具协议', () => {
  it('spawn-parent 接受合法 pluginTools', () => {
    expect(parseAgentCommand(spawn([tool]))).not.toBeNull();
    expect(parseAgentCommand(spawn([{ ...tool, timeoutMs: 1000 }]))).not.toBeNull();
    expect(parseAgentCommand(spawn([{ ...tool, timeoutMs: 600_000 }]))).not.toBeNull();
    expect(parseAgentCommand(spawn([{ ...tool, readOnly: true }]))).not.toBeNull();
    expect(parseAgentCommand(spawn([{ ...tool, readOnly: 'yes' }]))).toBeNull();
  });

  it.each([
    ['非数组', 'x'],
    ['名称与插件 id 不符', [{ ...tool, pluginId: 'other.demo' }]],
    ['不是插件工具名', [{ ...tool, name: 'bash' }]],
    ['parameters 非对象', [{ ...tool, parameters: 'x' }]],
    ['多余字段', [{ ...tool, extra: 1 }]],
    ['重名', [tool, tool]],
    ['超时过小', [{ ...tool, timeoutMs: 999 }]],
    ['超时过大', [{ ...tool, timeoutMs: 600_001 }]],
    ['超时不是整数', [{ ...tool, timeoutMs: 1500.5 }]],
  ])('spawn-parent 拒绝脏 pluginTools：%s', (_label, value) => {
    expect(parseAgentCommand(spawn(value))).toBeNull();
  });

  const plan = {
    observe: ['session_start', 'before_compact'],
    intercept: [{ event: 'tool_call', tools: ['bash'] }, { event: 'input' }],
    inject: true,
  };

  it('spawn-parent 接受 pluginEvents，可拦截事件也能只观察', () => {
    for (const pluginEvents of [plan, { ...plan, observe: ['tool_call', 'input'] }]) {
      expect(
        parseAgentCommand({ ...spawn(undefined), pluginTools: undefined, pluginEvents })
      ).not.toBeNull();
    }
  });

  it.each([
    ['before_compact 之外的未知事件', { ...plan, observe: ['nope'] }],
    ['重复订阅', { ...plan, observe: ['session_start', 'session_start'] }],
    ['未知事件', { ...plan, intercept: [{ event: 'session_end' }] }],
    ['inject 不是布尔', { ...plan, inject: 'yes' }],
    ['多余字段', { ...plan, extra: true }],
  ])('spawn-parent 拒绝脏 pluginEvents：%s', (_label, pluginEvents) => {
    expect(
      parseAgentCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/repo',
        model,
        pluginEvents,
      })
    ).toBeNull();
  });

  it('plugin-event / plugin-intercept 事件', () => {
    const buckets = {
      system: 1,
      instructions: 2,
      skills: 3,
      tools: 4,
      conversation: 5,
      compaction: 0,
      reminders: 0,
    };
    const usage = { input: 10, output: 2, cacheRead: 90, cacheWrite: 0 };
    const contextUsage = (data: unknown) =>
      parseAgentWorkerEvent({
        type: 'plugin-event',
        identity: parent,
        seq: 1,
        event: 'context_usage',
        data,
      });
    expect(
      contextUsage({ used: 15, estimated: false, contextWindow: 100, percent: 15, buckets, usage })
    ).not.toBeNull();
    expect(
      contextUsage({
        used: 15,
        estimated: false,
        buckets,
        usage: { ...usage, reasoningTokens: 42 },
      })
    ).not.toBeNull();
    expect(
      contextUsage({
        used: 15,
        estimated: false,
        buckets,
        usage: { ...usage, reasoningTokens: -1 },
      })
    ).toBeNull();
    expect(
      contextUsage({
        used: 15,
        estimated: false,
        buckets,
        usage: { ...usage, extra: 1 },
      })
    ).toBeNull();
    expect(contextUsage({ used: 15, estimated: true, buckets })).not.toBeNull();
    expect(contextUsage({ used: 15, estimated: true, buckets: { system: 1 } })).toBeNull();
    expect(contextUsage({ used: -1, estimated: true, buckets })).toBeNull();
    const parts = [
      { kind: 'tools', tokens: 4, items: [{ name: 'mcp__gh', tag: 'mcp', n: 2, tokens: 4 }] },
      { kind: 'chat', tokens: 5, items: [{ name: '1', tag: 'turn', tokens: 5 }] },
    ];
    expect(contextUsage({ used: 15, estimated: true, buckets, parts, turns: 1 })).not.toBeNull();
    expect(
      contextUsage({ used: 15, estimated: true, buckets, parts: [{ ...parts[0], kind: 'x' }] })
    ).toBeNull();
    expect(
      contextUsage({
        used: 15,
        estimated: true,
        buckets,
        parts: [
          { kind: 'chat', tokens: 1, items: Array(25).fill({ name: '1', tag: 'turn', tokens: 0 }) },
        ],
      })
    ).toBeNull();
    expect(contextUsage({ used: 15, estimated: true, buckets, usage: { input: 1 } })).toBeNull();
    expect(
      parseAgentWorkerEvent({
        type: 'plugin-event',
        identity: parent,
        seq: 1,
        event: 'session_start',
        data: { reason: 'startup' },
      })
    ).not.toBeNull();
    expect(
      parseAgentWorkerEvent({
        type: 'plugin-event',
        identity: parent,
        seq: 1,
        event: 'before_compact',
        data: { reason: 'manual' },
      })
    ).toBeNull();
    expect(
      parseAgentWorkerEvent({
        type: 'plugin-event',
        identity: parent,
        seq: 1,
        event: 'agent_start',
        data: { extra: 1 },
      })
    ).toBeNull();
    expect(
      parseAgentWorkerEvent({
        type: 'plugin-event',
        identity: parent,
        seq: 1,
        event: 'agent_start',
        data: {},
      })
    ).not.toBeNull();
    expect(
      parseAgentWorkerEvent({
        type: 'plugin-event',
        identity: parent,
        seq: 1,
        event: 'agent_start',
        data: { model: { provider: 'anthropic', modelId: 'claude-opus' } },
      })
    ).not.toBeNull();
    expect(
      parseAgentWorkerEvent({
        type: 'plugin-event',
        identity: parent,
        seq: 1,
        event: 'agent_start',
        data: { model: { provider: 'anthropic', modelId: 'claude-opus', baseUrl: 'https://x' } },
      })
    ).toBeNull();
    expect(
      parseAgentWorkerEvent({
        type: 'plugin-event',
        identity: parent,
        seq: 1,
        event: 'agent_start',
        data: { model: { provider: '', modelId: 'claude-opus' } },
      })
    ).toBeNull();
    expect(
      parseAgentWorkerEvent({
        type: 'plugin-intercept',
        identity: parent,
        seq: 2,
        requestId: 'r1',
        event: 'tool_call',
        payload: { toolCallId: 'c1', toolName: 'bash', input: { command: 'ls' } },
      })
    ).not.toBeNull();
    for (const [event, data] of [
      ['tool_call', { toolCallId: 'c1', toolName: 'bash', input: {} }],
      ['tool_call', { toolCallId: 'p1/1', parentToolCallId: 'p1', toolName: 'read', input: {} }],
      [
        'tool_result',
        { toolCallId: 'c1', toolName: 'bash', input: {}, content: 'ok', isError: false },
      ],
      [
        'tool_result',
        {
          toolCallId: 'p1/1',
          parentToolCallId: 'p1',
          toolName: 'read',
          input: {},
          content: 'ok',
          isError: false,
        },
      ],
      ['input', { text: 'hi', source: 'interactive' }],
    ] as const) {
      expect(
        parseAgentWorkerEvent({ type: 'plugin-event', identity: parent, seq: 3, event, data })
      ).not.toBeNull();
    }
    expect(
      parseAgentWorkerEvent({
        type: 'plugin-intercept',
        identity: parent,
        seq: 2,
        requestId: 'r1',
        event: 'tool_call',
        payload: {
          toolCallId: 'p1/1',
          parentToolCallId: 'p1',
          toolName: 'read',
          input: { path: 'a.ts' },
        },
      })
    ).not.toBeNull();
    for (const badParent of ['', 'x'.repeat(513), 123]) {
      expect(
        parseAgentWorkerEvent({
          type: 'plugin-event',
          identity: parent,
          seq: 3,
          event: 'tool_call',
          data: { toolCallId: 'p1/1', parentToolCallId: badParent, toolName: 'read', input: {} },
        })
      ).toBeNull();
      expect(
        parseAgentWorkerEvent({
          type: 'plugin-intercept',
          identity: parent,
          seq: 2,
          requestId: 'r1',
          event: 'tool_result',
          payload: {
            toolCallId: 'p1/1',
            parentToolCallId: badParent,
            toolName: 'read',
            input: {},
            content: 'ok',
            isError: false,
          },
        })
      ).toBeNull();
    }
    expect(
      parseAgentWorkerEvent({
        type: 'plugin-event',
        identity: parent,
        seq: 3,
        event: 'tool_call',
        data: { toolName: 'bash' },
      })
    ).toBeNull();
    expect(
      parseAgentWorkerEvent({
        type: 'plugin-intercept',
        identity: parent,
        seq: 2,
        requestId: 'r1',
        event: 'tool_call',
        payload: { toolName: 'bash' },
      })
    ).toBeNull();
  });

  it('plugin-intercept-result / progress / inject 命令', () => {
    expect(
      parseAgentCommand({
        type: 'plugin-intercept-result',
        identity: parent,
        requestId: 'r1',
        ok: true,
        result: { block: true },
      })
    ).not.toBeNull();
    expect(
      parseAgentCommand({
        type: 'plugin-intercept-result',
        identity: parent,
        requestId: 'r1',
        ok: false,
        result: {},
      })
    ).toBeNull();
    expect(
      parseAgentCommand({
        type: 'plugin-tool-progress',
        identity: parent,
        requestId: 'r1',
        text: 'x'.repeat(16 * 1024),
      })
    ).not.toBeNull();
    expect(
      parseAgentCommand({
        type: 'plugin-tool-progress',
        identity: parent,
        requestId: 'r1',
        text: 'x'.repeat(16 * 1024 + 1),
      })
    ).toBeNull();
    expect(
      parseAgentCommand({
        type: 'plugin-inject',
        identity: parent,
        pluginId: 'example.demo',
        pluginName: 'Demo',
        text: 'hello',
        deliverAs: 'nextTurn',
        triggerTurn: false,
      })
    ).not.toBeNull();
    // 插件上限是 32K，宿主包上不可信包裹后会略长，送进 worker 时要放得下
    expect(
      parseAgentCommand({
        type: 'plugin-inject',
        identity: parent,
        pluginId: 'example.demo',
        pluginName: 'Demo',
        text: 'x'.repeat(32 * 1024 + 100),
        deliverAs: 'followUp',
        triggerTurn: true,
      })
    ).not.toBeNull();
    expect(
      parseAgentCommand({
        type: 'plugin-inject',
        identity: parent,
        pluginId: 'example.demo',
        pluginName: 'Demo',
        text: 'x'.repeat(36 * 1024 + 1),
        deliverAs: 'steer',
        triggerTurn: true,
      })
    ).toBeNull();
    expect(
      parseAgentCommand({
        type: 'plugin-inject',
        identity: parent,
        pluginId: 'example.demo',
        pluginName: 'Demo',
        text: 'hello',
        deliverAs: 'now',
        triggerTurn: false,
      })
    ).toBeNull();
    const withImages = (images: unknown) =>
      parseAgentCommand({
        type: 'plugin-inject',
        identity: parent,
        pluginId: 'example.demo',
        pluginName: 'Demo',
        text: 'hello',
        images,
        deliverAs: 'followUp',
        triggerTurn: true,
      });
    expect(withImages([{ data: 'AAAA', mimeType: 'image/jpeg' }])).not.toBeNull();
    expect(withImages([{ data: 'AAAA', mimeType: 'application/pdf' }])).toBeNull();
    expect(withImages('AAAA')).toBeNull();
    const withOrigin = (extra: Record<string, unknown>) =>
      parseAgentCommand({
        type: 'plugin-inject',
        identity: parent,
        pluginId: 'example.demo',
        pluginName: 'Demo',
        text: 'hello',
        deliverAs: 'followUp',
        triggerTurn: true,
        ...extra,
      });
    expect(withOrigin({ origin: 'owner' })).toMatchObject({ origin: 'owner' });
    expect(withOrigin({ origin: 'external' })).toMatchObject({ origin: 'external' });
    expect(withOrigin({ origin: 'trusted' })).toBeNull();
    expect(withOrigin({ ownerConfirm: true })).toMatchObject({ ownerConfirm: true });
    expect(withOrigin({ ownerConfirm: false })).toMatchObject({ ownerConfirm: false });
    expect(withOrigin({ ownerConfirm: 'yes' })).toBeNull();
    expect(withOrigin({ ownerConfirm: 1 })).toBeNull();
    expect(
      withOrigin({
        sender: { channel: 'telegram', userId: 7, isOwner: true, role: 'owner' },
      })
    ).toMatchObject({ sender: { channel: 'telegram', userId: '7' } });
    expect(
      (
        withOrigin({
          sender: { channel: 'telegram', userId: '7', isOwner: true },
        }) as { sender?: object } | null
      )?.sender
    ).not.toHaveProperty('isOwner');
    expect(withOrigin({ sender: { channel: 'bad channel' } })).toBeNull();
    expect(withOrigin({ sender: [] })).toBeNull();
  });

  it('plugin-tool-result 成功与失败两种形状', () => {
    const base = { type: 'plugin-tool-result', identity: parent, requestId: 'r1' };
    expect(parseAgentCommand({ ...base, ok: true, result: { content: 'x' } })).not.toBeNull();
    expect(parseAgentCommand({ ...base, ok: false, error: 'bad' })).not.toBeNull();
    expect(parseAgentCommand({ ...base, ok: false, result: {} })).toBeNull();
  });

  it('plugin-tool-invoke / cancel 事件', () => {
    const invoke = {
      type: 'plugin-tool-invoke',
      identity: parent,
      seq: 1,
      requestId: 'r1',
      toolName: tool.name,
      args: {},
    };
    expect(parseAgentWorkerEvent(invoke)).not.toBeNull();
    expect(parseAgentWorkerEvent({ ...invoke, toolName: 'bash' })).toBeNull();
    expect(
      parseAgentWorkerEvent({
        type: 'plugin-tool-cancel',
        identity: parent,
        seq: 2,
        requestId: 'r1',
      })
    ).not.toBeNull();
  });

  it('投影消息的插件来源必须完整合法', () => {
    const snapshot = (pluginSource: unknown) =>
      parseAgentWorkerEvent({
        type: 'message-upsert',
        identity: parent,
        seq: 9,
        index: 0,
        message: { role: 'custom', content: [], pluginSource },
      });
    expect(snapshot({ pluginId: 'enso.example.notes', pluginName: 'Notes' })).not.toBeNull();
    expect(snapshot({ pluginId: 'enso.example.notes' })).toBeNull();
    expect(snapshot({ pluginId: '../x', pluginName: 'N' })).toBeNull();
  });

  it('agent_end 只接受字符串 text（≤64KB），agent_start 拒绝无关字段', () => {
    const event = (name: string, data: unknown) =>
      parseAgentWorkerEvent({ type: 'plugin-event', identity: parent, seq: 1, event: name, data });
    expect(event('agent_end', { text: '答' })).not.toBeNull();
    expect(event('agent_end', {})).not.toBeNull();
    expect(event('agent_end', { text: 1 })).toBeNull();
    expect(event('agent_end', { text: 'a'.repeat(64 * 1024 + 1) })).toBeNull();
    expect(event('agent_end', { text: '', extra: 1 })).toBeNull();
    expect(event('agent_end', { text: '', silent: true })).not.toBeNull();
    expect(event('agent_end', { text: '', silent: false })).toBeNull();
    expect(event('agent_start', { text: 'x' })).toBeNull();
  });

  describe('子会话来源 agent', () => {
    const childIdentity = {
      sessionId: 'conversation-1::cw-scout',
      generation: '22222222-2222-4222-8222-222222222222',
    };
    const agent = {
      kind: 'subagent',
      sessionId: childIdentity.sessionId,
      name: 'Scout-1',
      agentType: 'Scout',
    };
    const invoke = {
      type: 'plugin-tool-invoke',
      identity: childIdentity,
      seq: 1,
      requestId: 'r1',
      toolName: tool.name,
      args: {},
    };
    const event = {
      type: 'plugin-event',
      identity: childIdentity,
      seq: 1,
      event: 'agent_end',
      data: {},
    };

    it('plugin-tool-invoke / plugin-event 接受与 identity 一致的来源', () => {
      expect(parseAgentWorkerEvent({ ...invoke, agent })).not.toBeNull();
      expect(parseAgentWorkerEvent({ ...event, agent })).not.toBeNull();
      const { agentType: _omit, ...coworker } = { ...agent, kind: 'coworker' };
      expect(parseAgentWorkerEvent({ ...invoke, agent: coworker })).not.toBeNull();
    });

    it.each([
      ['来源不是本会话', { ...agent, sessionId: 'conversation-1::cw-other' }],
      ['主会话冒充子会话', { ...agent, sessionId: 'conversation-1' }],
      ['未知类型', { ...agent, kind: 'main' }],
      ['缺名字', { ...agent, name: '' }],
      ['多余字段', { ...agent, extra: 1 }],
    ])('拒绝脏来源：%s', (_label, bad) => {
      expect(parseAgentWorkerEvent({ ...invoke, agent: bad })).toBeNull();
      expect(parseAgentWorkerEvent({ ...event, agent: bad })).toBeNull();
    });

    it('子会话的 before_compact 走通知通道，主会话仍不允许', () => {
      const compact = { ...event, event: 'before_compact', data: { reason: 'threshold' } };
      expect(parseAgentWorkerEvent({ ...compact, agent })).not.toBeNull();
      expect(parseAgentWorkerEvent(compact)).toBeNull();
      expect(parseAgentWorkerEvent({ ...compact, agent, data: {} })).toBeNull();
    });

    it('子会话的拦截只接受带来源的 tool_call；其余事件与脏来源拒绝', () => {
      const intercept = {
        type: 'plugin-intercept',
        identity: childIdentity,
        seq: 1,
        requestId: 'r1',
        event: 'tool_call',
        payload: { toolCallId: 'c', toolName: 'bash', input: {} },
      };
      expect(parseAgentWorkerEvent({ ...intercept, agent })).not.toBeNull();
      expect(
        parseAgentWorkerEvent({
          ...intercept,
          agent,
          event: 'tool_result',
          payload: { toolCallId: 'c', toolName: 'bash', input: {}, content: '', isError: false },
        })
      ).toBeNull();
      expect(
        parseAgentWorkerEvent({
          ...intercept,
          agent,
          event: 'input',
          payload: { text: 'hi', source: 'interactive' },
        })
      ).toBeNull();
      expect(
        parseAgentWorkerEvent({
          ...intercept,
          agent,
          event: 'before_compact',
          payload: { reason: 'threshold' },
        })
      ).toBeNull();
      expect(
        parseAgentWorkerEvent({
          ...intercept,
          agent: { ...agent, sessionId: 'conversation-1::cw-other' },
        })
      ).toBeNull();
    });
  });
});

describe('session_open 下发字段', () => {
  const base = { type: 'spawn-parent', identity: parent, cwd: '/repo', model };

  it('spawn-parent 接受 sessionPluginTools 与 sessionEnv', () => {
    expect(
      parseAgentCommand({
        ...base,
        pluginTools: [tool],
        sessionPluginTools: [tool.name],
        sessionEnv: { BOARD_ID: 'b1', TEAM: '' },
      })
    ).not.toBeNull();
    expect(parseAgentCommand({ ...base, sessionPluginTools: [], sessionEnv: {} })).not.toBeNull();
    expect(
      parseAgentCommand({ ...base, sessionMcpServers: ['plugin-example-demo-board'] })
    ).not.toBeNull();
  });

  it.each<[string, Record<string, unknown>]>([
    ['工具名非数组', { sessionPluginTools: 'x' }],
    ['工具名空串', { sessionPluginTools: [''] }],
    ['工具名超长', { sessionPluginTools: ['x'.repeat(65)] }],
    ['工具名过多', { sessionPluginTools: Array.from({ length: 201 }, (_, i) => `t${i}`) }],
    ['MCP 服务名非数组', { sessionMcpServers: 'plugin-x' }],
    ['MCP 服务名空串', { sessionMcpServers: [''] }],
    ['env 非对象', { sessionEnv: ['BOARD_ID'] }],
    ['env 敏感键', { sessionEnv: { PATH: '/evil' } }],
    ['env 小写敏感键', { sessionEnv: { ld_preload: 'x' } }],
    ['env 键不合法', { sessionEnv: { 'A-B': 'x' } }],
    ['env 值非字符串', { sessionEnv: { BOARD_ID: 1 } }],
    ['env 值含 NUL', { sessionEnv: { BOARD_ID: 'a\0b' } }],
    ['env 值超长', { sessionEnv: { BOARD_ID: 'x'.repeat(4097) } }],
    [
      'env 过多',
      { sessionEnv: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`V${i}`, 'v'])) },
    ],
  ])('spawn-parent 拒绝：%s', (_label, patch) => {
    expect(parseAgentCommand({ ...base, ...patch })).toBeNull();
  });
});
