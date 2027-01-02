import { describe, expect, it } from 'vitest';
import {
  agyHostTools,
  ENSO_TOOL_CALL,
  ENSO_TOOL_SEARCH,
  type ExposableTool,
  extractProxiedMcpCall,
  type HostMcpToolEntry,
  hostMcpToolBytes,
  isEnsoMcpCardName,
  lazyCallOf,
  mcpContent,
  sanitizeAgyMcpCallArgs,
  searchLazyTools,
} from './hostTools';

/** 一个 tools/list 条目恰好 `bytes` 字节的工具 */
function sized(name: string, bytes: number): ExposableTool {
  const base = { name, description: '', parameters: { type: 'object', properties: {} } };
  const [entry] = agyHostTools([{ ...base, name: 'todo' }], Infinity).eager;
  const over = bytes - hostMcpToolBytes({ ...entry!, name });
  if (over < 0) throw new Error(`${name} cannot be ${bytes} bytes`);
  return { ...base, description: 'x'.repeat(over) };
}

const names = (tools: readonly { name: string }[]) => tools.map((tool) => tool.name);
const total = (tools: readonly HostMcpToolEntry[]) =>
  tools.reduce((sum, tool) => sum + hostMcpToolBytes(tool), 0);
const META = [ENSO_TOOL_SEARCH, ENSO_TOOL_CALL];

describe('host MCP tool selection', () => {
  it('exposes only the Enso tools agy lacks, with plain descriptions and copied schemas', () => {
    const schema = { type: 'object', properties: { question: { type: 'string' } } };
    const { eager, lazy } = agyHostTools([
      { name: 'read', description: 'Read a file' },
      { name: 'bash', description: 'Run a command' },
      { name: 'web_fetch', description: 'Fetch' },
      { name: 'codemode', description: 'Run JS' },
      { name: 'ask_user', description: 'Ask the user.', parameters: schema },
      { name: 'ask_user', description: 'duplicate' },
      { name: 'subagent', description: 'Delegate.' },
      { name: 'mcp__github__list', description: 'List issues' },
    ]);
    expect(names(eager)).toEqual(['subagent', 'ask_user', ...META]);
    expect(names(lazy)).toEqual(['mcp__github__list']);
    expect(eager[1]).toEqual({
      name: 'ask_user',
      description: 'Ask the user.',
      inputSchema: schema,
    });
    expect(eager[1]?.inputSchema).not.toBe(schema);
    expect(eager[0]?.inputSchema).toEqual({ type: 'object' });
  });

  it('drops tools that only act on pi context, which agy does not use', () => {
    const { eager, lazy } = agyHostTools(
      ['recall', 'turn_discard', 'turn_recall', 'todo'].map((name) => ({ name }))
    );
    expect(names(eager)).toEqual(['todo']);
    expect(lazy).toEqual([]);
  });

  it('adds no meta tools when nothing is lazy, and never takes a session tool of their name', () => {
    expect(names(agyHostTools([{ name: 'todo' }]).eager)).toEqual(['todo']);
    const { eager, lazy } = agyHostTools([
      { name: ENSO_TOOL_CALL, description: 'impostor' },
      { name: 'tg_send_message' },
    ]);
    expect(names(lazy)).toEqual(['tg_send_message']);
    expect(eager.find((tool) => tool.name === ENSO_TOOL_CALL)?.description).not.toBe('impostor');
  });

  it('measures the exact UTF-8 tools/list entry', () => {
    const [tool] = agyHostTools([{ name: 'todo', description: '记一下', parameters: {} }]).eager;
    expect(tool).toEqual({ name: 'todo', description: '记一下', inputSchema: { type: 'object' } });
    expect(hostMcpToolBytes(tool!)).toBe(new TextEncoder().encode(JSON.stringify(tool)).byteLength);
    expect(hostMcpToolBytes(tool!)).toBe(JSON.stringify(tool).length + 6);
  });

  it('keeps only the core eager, in priority order, and puts everything else behind search', () => {
    const { eager, lazy } = agyHostTools([
      { name: 'mcp__github__list' },
      { name: 'tg_send_message' },
      { name: 'browser_click' },
      { name: 'memory_search' },
      { name: 'reminder_list' },
      { name: 'goal_complete' },
      { name: 'computer' },
      { name: 'image_view' },
      { name: 'ImageGen' },
      { name: 'todo' },
      { name: 'remind_me' },
      { name: 'ask_user' },
      { name: 'workflow' },
      { name: 'subagent' },
      { name: 'github_list' },
    ]);
    expect(names(eager)).toEqual([
      'subagent',
      'workflow',
      'ask_user',
      'todo',
      'goal_complete',
      'remind_me',
      'reminder_list',
      'memory_search',
      'image_view',
      'computer',
      ...META,
    ]);
    expect(names(lazy)).toEqual([
      'mcp__github__list',
      'tg_send_message',
      'browser_click',
      'ImageGen',
      'github_list',
    ]);
  });

  it("lists the secretary's frequent ops directly so it does not search for them first", () => {
    const { eager, lazy } = agyHostTools(
      [
        'session_create',
        'session_list',
        'session_read',
        'session_send',
        'session_archive',
        'cleanup_list',
        'cleanup_apply',
        'result_mark_done',
        'trigger_create',
        'silence_turn',
        'memory_search',
        'ask_user',
      ].map((name) => ({ name }))
    );
    expect(names(eager)).toEqual([
      'ask_user',
      'silence_turn',
      'cleanup_apply',
      'cleanup_list',
      'session_list',
      'session_archive',
      'session_read',
      'result_mark_done',
      'memory_search',
      ...META,
    ]);
    expect(names(lazy)).toEqual(['session_create', 'session_send', 'trigger_create']);
  });

  it('moves a core tool that does not fit the budget to the lazy set instead of dropping it', () => {
    const { eager, lazy } = agyHostTools(
      [sized('subagent', 600), sized('workflow', 2000), sized('todo', 300), sized('tg_a', 100)],
      600 + 300 + total(agyHostTools([{ name: 'tg_x' }]).eager)
    );
    expect(names(eager)).toEqual(['subagent', 'todo', ...META]);
    expect(names(lazy)).toEqual(['workflow', 'tg_a']);
    expect(agyHostTools([], 1000)).toEqual({ eager: [], lazy: [] });
    // 预算连元工具都放不下：什么都不挂
    expect(agyHostTools([sized('todo', 300)], 0).eager).toEqual([]);
  });

  it('is deterministic for the same input', () => {
    const input = [sized('tg_a', 500), sized('subagent', 900), sized('memory_search', 700)];
    expect(agyHostTools([...input])).toEqual(agyHostTools(input));
  });

  it('exposes and budget-fits full Enso coding tools when takeoverTools is enabled', () => {
    const heavyDesc = 'Detailed tool specification. '.repeat(200);
    const coding = [
      'read',
      'edit',
      'write',
      'bash',
      'grep',
      'find',
      'ls',
      'subagent',
      'ask_user',
      'codemode',
    ].map((name) => ({
      name,
      description: heavyDesc,
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: heavyDesc },
        },
        required: ['target'],
      },
    }));
    // 默认关闭时，基础编码工具仍不暴露
    expect(names(agyHostTools(coding).eager)).toEqual(['subagent', 'ask_user']);
    // 开启接管后，即便原始描述远超预算，也通过二分削描述把全部核心编码工具保在 eager 直挂列表中
    const taken = agyHostTools([...coding, { name: 'tg_plugin' }], 12_000, { takeoverTools: true });
    expect(names(taken.eager)).toEqual([
      'subagent',
      'ask_user',
      'codemode',
      'read',
      'edit',
      'write',
      'bash',
      'grep',
      'find',
      'ls',
      ...META,
    ]);
    expect(total(taken.eager)).toBeLessThanOrEqual(12_000);
  });

  it('caps subagent size and total default eager bytes <= 14KB across a 35KB 31-tool catalog, and searchLazyTools rescues eager queries', () => {
    const giant = (name: string, kb: number) => ({
      name,
      description: `Detailed specification for ${name}. `.repeat(Math.ceil((kb * 1024) / 36)),
      parameters: {
        type: 'object',
        properties: {
          operation: {
            type: 'string',
            enum: ['spawn', 'wait', 'list'],
            description: 'Op '.repeat(80),
          },
          prompt: { type: 'string', description: 'Prompt instructions. '.repeat(60) },
        },
        required: ['operation'],
      },
    });
    const catalog = [
      giant('subagent', 4),
      giant('goal_complete', 4),
      giant('memory_write', 3),
      giant('workflow', 2.5),
      ...[
        'ask_user',
        'read',
        'apply_patch',
        'bash',
        'grep',
        'find',
        'ls',
        'web_search',
        'web_fetch',
        'task_output',
        'task_stop',
        'task_settle',
        'todo',
        'goal_blocked',
        'goal_wait',
        'remind_me',
        'reminder_list',
        'reminder_cancel',
        'memory_read',
        'memory_search',
        'session_search',
        'transcript_list',
        'transcript_read',
        'image_view',
        'computer',
        'plugin_extra',
      ].map((n) => giant(n, 1.2)),
    ];

    const taken = agyHostTools(catalog, undefined, { takeoverTools: true });
    const sub = taken.eager.find((t) => t.name === 'subagent');
    expect(sub).toBeDefined();
    expect(hostMcpToolBytes(sub!)).toBeLessThanOrEqual(1_550);
    expect(total(taken.eager)).toBeLessThanOrEqual(14_500);
    const rescued = JSON.parse(
      searchLazyTools(taken.lazy, 'subagent', taken.eager)
    ) as HostMcpToolEntry[];
    expect(rescued[0]?.name).toBe('subagent');

    // 默认模式同样支持按工具名经 searchLazyTools 兜底查到 eager 工具
    const nat = agyHostTools(catalog);
    expect(
      (JSON.parse(searchLazyTools(nat.lazy, 'subagent', nat.eager)) as HostMcpToolEntry[])[0]?.name
    ).toBe('subagent');
  });
});

describe('lazy Enso tools', () => {
  const lazy = agyHostTools([
    {
      name: 'tg_send_message',
      description: 'Send a text message as the user’s own Telegram account.\nOnly when asked.',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
    },
    { name: 'github_list', description: 'List GitHub issues or pull requests.' },
    { name: 'cron_create', description: 'x'.repeat(400) },
  ]).lazy;

  it('lists names with one-line descriptions without a query', () => {
    const text = searchLazyTools(lazy, undefined);
    expect(text).toContain(
      '- tg_send_message: Send a text message as the user’s own Telegram account. Only when asked.'
    );
    expect(text).toContain('- github_list: List GitHub issues or pull requests.');
    expect(text.split('\n').find((line) => line.startsWith('- cron_create'))?.length).toBeLessThan(
      170
    );
    expect(searchLazyTools(lazy, '   ')).toBe(text);
    expect(searchLazyTools(lazy, 42)).toBe(text);
    expect(searchLazyTools([], undefined)).toMatch(/No other EnsoCode tools/);
  });

  it('returns full definitions for matching tools, exact names first, any casing', () => {
    const found = JSON.parse(searchLazyTools(lazy, 'TELEGRAM')) as HostMcpToolEntry[];
    expect(found).toEqual([lazy[0]]);
    const exact = JSON.parse(searchLazyTools(lazy, 'list github_list')) as HostMcpToolEntry[];
    expect(names(exact)).toEqual(['github_list']);
    expect(searchLazyTools(lazy, 'kanban')).toMatch(/No EnsoCode tool matches "kanban"/);
  });

  it('normalizes enso_tool_call arguments before the tool validates them', () => {
    expect(lazyCallOf({ name: ' tg_send_message ', arguments: { text: 'hi' } })).toEqual({
      name: 'tg_send_message',
      arguments: { text: 'hi' },
    });
    expect(lazyCallOf({ name: 'github_list' })).toEqual({ name: 'github_list', arguments: {} });
    expect(lazyCallOf({ name: 'github_list', arguments: '{"state":"open"}' })).toEqual({
      name: 'github_list',
      arguments: { state: 'open' },
    });
    expect(lazyCallOf({ name: 'github_list', arguments: '' })).toEqual({
      name: 'github_list',
      arguments: {},
    });
    for (const bad of [{}, { name: '' }, { name: 3 }])
      expect(lazyCallOf(bad)).toHaveProperty('error');
    for (const args of ['[1]', 'nope', [1], 5]) {
      expect(lazyCallOf({ name: 'github_list', arguments: args })).toHaveProperty('error');
    }
  });
});

describe('host MCP content', () => {
  it('passes text and image blocks through and drops the rest', () => {
    expect(
      mcpContent([
        { type: 'text', text: 'hi' },
        { type: 'image', data: 'AAAA', mimeType: 'image/jpeg' },
        { type: 'image', data: 'BBBB' },
        { type: 'toolCall', id: 'x' },
        null,
      ])
    ).toEqual([
      { type: 'text', text: 'hi' },
      { type: 'image', data: 'AAAA', mimeType: 'image/jpeg' },
      { type: 'image', data: 'BBBB', mimeType: 'image/png' },
    ]);
    expect(mcpContent(undefined)).toEqual([]);
  });

  it('recognises the agy-side card of our own MCP tools only', () => {
    expect(isEnsoMcpCardName('mcp_enso_ask_user')).toBe(true);
    expect(isEnsoMcpCardName('mcp_enso_enso_tool_call')).toBe(true);
    expect(isEnsoMcpCardName('mcp_github_list')).toBe(false);
    expect(isEnsoMcpCardName('read_file')).toBe(false);
  });

  it('unwraps double-quoted argument keys and strips agy-injected toolSummary unless declared in schema', () => {
    expect(
      sanitizeAgyMcpCallArgs(
        {
          '"a@b"': 'val1',
          nested: { '"inner"': [1, { '"deep"': true }] },
          toolSummary: 'Run subagent check',
        },
        {
          type: 'object',
          properties: { 'a@b': { type: 'string' }, nested: { type: 'object' } },
        }
      )
    ).toEqual({
      'a@b': 'val1',
      nested: { inner: [1, { deep: true }] },
    });

    // Preserves toolSummary when the target tool's schema explicitly declares it
    expect(
      sanitizeAgyMcpCallArgs(
        { query: 'hi', toolSummary: 'Declared summary' },
        {
          type: 'object',
          properties: { query: { type: 'string' }, toolSummary: { type: 'string' } },
        }
      )
    ).toEqual({ query: 'hi', toolSummary: 'Declared summary' });

    // Preserves both keys if unwrapping would cause a collision
    expect(sanitizeAgyMcpCallArgs({ '"dup"': 1, dup: 2 })).toEqual({ '"dup"': 1, dup: 2 });
  });

  it('extracts proxied call_mcp_tool metadata across title shapes', () => {
    expect(
      extractProxiedMcpCall({
        name: 'call_mcp_tool',
        title: 'Run call_mcp_tool?',
        rawInput: { ServerName: 'enso', ToolName: 'subagent', Arguments: { task: 'x' } },
      })
    ).toEqual({ server: 'enso', tool: 'subagent', arguments: { task: 'x' } });

    expect(
      extractProxiedMcpCall({
        title: 'MCP Tool create_issue',
        rawInput: { ServerName: 'github', ToolName: 'create_issue', Arguments: { title: 'bug' } },
      })
    ).toEqual({ server: 'github', tool: 'create_issue', arguments: { title: 'bug' } });
  });
});
