import {
  type Api,
  type AssistantMessage,
  type Context,
  createAssistantMessageEventStream,
  type Model,
  type ToolCall,
} from '@earendil-works/pi-ai';
import { streamSimple as completionsStreamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it } from 'vitest';
import { type MockLlmServer, startMockLlmServer } from '../testing/mockLlm';
import {
  activeToolNamesFromContext,
  installToolCallRepair,
  repairToolArgumentsJson,
  repairToolCall,
  resolveToolNameAlias,
} from './toolCallRepair';

const servers: MockLlmServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close();
  }
});

describe('repairToolArgumentsJson', () => {
  it('accepts valid JSON objects without marking repaired', () => {
    expect(repairToolArgumentsJson('{"path":"a.ts","line":10}')).toEqual({
      ok: true,
      value: { path: 'a.ts', line: 10 },
      repaired: false,
    });
  });

  it('repairs markdown fences, trailing commas, single quotes, unquoted keys, comments, and Python literals', () => {
    const fenced = '```json\n{"path": "src/a.ts",}\n```';
    expect(repairToolArgumentsJson(fenced)).toEqual({
      ok: true,
      value: { path: 'src/a.ts' },
      repaired: true,
    });

    const messy = `{
      // inline comment
      path: 'src/app.ts',
      recursive: True,
      dry_run: False,
      filter: None,
      /* block comment */
      tags: ['a', 'b',],
    }`;
    expect(repairToolArgumentsJson(messy)).toEqual({
      ok: true,
      value: {
        path: 'src/app.ts',
        recursive: true,
        dry_run: false,
        filter: null,
        tags: ['a', 'b'],
      },
      repaired: true,
    });
  });

  it('escapes raw newlines inside strings and trims stray trailing braces', () => {
    const withNewline = '{"content":"line 1\nline 2"}}';
    expect(repairToolArgumentsJson(withNewline)).toEqual({
      ok: true,
      value: { content: 'line 1\nline 2' },
      repaired: true,
    });
  });

  it('closes missing outer brace when strings are complete, but rejects mid-string truncation', () => {
    expect(repairToolArgumentsJson('{"path":"a.ts","limit":5')).toEqual({
      ok: true,
      value: { path: 'a.ts', limit: 5 },
      repaired: true,
    });

    const truncatedMidString = '{"path":"a.ts","content":"hello wor';
    expect(repairToolArgumentsJson(truncatedMidString).ok).toBe(false);
  });

  it('rejects non-object JSON values (arrays and primitives)', () => {
    expect(repairToolArgumentsJson('[1, 2, 3]').ok).toBe(false);
    expect(repairToolArgumentsJson('"just a string"').ok).toBe(false);
    expect(repairToolArgumentsJson('42').ok).toBe(false);
  });
});

describe('resolveToolNameAlias', () => {
  const catalog = ['read_file', 'write', 'apply_patch', 'webSearch', 'bash'];

  it('matches exact, case-insensitive, and separator/camelCase variants against active catalog', () => {
    expect(resolveToolNameAlias('read_file', catalog)).toBe('read_file');
    expect(resolveToolNameAlias('BASH', catalog)).toBe('bash');
    expect(resolveToolNameAlias('ReadFile', catalog)).toBe('read_file');
    expect(resolveToolNameAlias('read-file', catalog)).toBe('read_file');
    expect(resolveToolNameAlias('read.file', catalog)).toBe('read_file');
    expect(resolveToolNameAlias('applyPatch', catalog)).toBe('apply_patch');
    expect(resolveToolNameAlias('applypatch', catalog)).toBe('apply_patch');
    expect(resolveToolNameAlias('web_search', catalog)).toBe('webSearch');
    expect(resolveToolNameAlias('web-search', catalog)).toBe('webSearch');
  });

  it('never aliases to undeclared tools and refuses ambiguous matches', () => {
    expect(resolveToolNameAlias('delete_file', catalog)).toBeUndefined();
    expect(resolveToolNameAlias('read_file', ['write', 'bash'])).toBeUndefined();
    expect(resolveToolNameAlias('ReadFile', ['read_file', 'read-file'])).toBeUndefined();
  });
});

describe('repairToolCall & installToolCallRepair', () => {
  it('collects active tools across context.tools and system message deltas', () => {
    const context: Context = {
      tools: [
        { name: 'read_file', description: 'read', parameters: {} },
        { name: 'old_tool', description: 'old', parameters: {} },
      ],
      messages: [
        {
          role: 'system',
          content: 'sys',
          toolsAdded: [{ name: 'apply_patch', description: 'patch', parameters: {} }],
          toolsRemoved: [{ name: 'old_tool' }],
          timestamp: 1,
        },
      ],
    };
    expect(activeToolNamesFromContext(context)).toEqual(['read_file', 'apply_patch']);
  });

  it('repairs aliased tool name and malformed arguments end-to-end against mockLlm', async () => {
    const server = await startMockLlmServer();
    servers.push(server);
    server.enqueue({
      kind: 'stream',
      toolCalls: [
        {
          id: 'call_fix_1',
          name: 'Read-File',
          argChunks: ["{path: 'src/index.ts',", ' limit: 20,}'],
        },
      ],
      stopReason: 'tool_calls',
    });

    const runtime = {
      streamSimple: completionsStreamSimple,
    } as unknown as ModelRuntime;
    installToolCallRepair(runtime);

    const model = {
      id: 'local-model',
      name: 'local-model',
      api: 'openai-completions',
      provider: 'custom',
      baseUrl: server.openaiBaseUrl,
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      contextWindow: 32_768,
      maxTokens: 4_096,
    } as Model<Api>;

    const context: Context = {
      tools: [{ name: 'read_file', description: 'Read a file', parameters: {} }],
      messages: [{ role: 'user', content: 'read index', timestamp: 1 }],
    };

    const msg = await runtime.streamSimple(model, context, { apiKey: 'test-key' }).result();
    const call = msg.content.find((block): block is ToolCall => block.type === 'toolCall');
    expect(call).toBeDefined();
    expect(call?.name).toBe('read_file');
    expect(call?.arguments).toEqual({ path: 'src/index.ts', limit: 20 });
    expect(call?.argumentsError).toBeUndefined();
  });

  it('does not rewrite length-truncated responses so outputLimitRecovery can reject and split them', async () => {
    const inner = () => {
      const stream = createAssistantMessageEventStream();
      const partial: AssistantMessage = {
        role: 'assistant',
        api: 'openai-completions',
        provider: 'test',
        model: 'm',
        content: [
          {
            type: 'toolCall',
            id: 'call_cut',
            name: 'Read-File',
            arguments: {},
            argumentsError: 'Invalid JSON',
          },
        ],
        stopReason: 'length',
        timestamp: 1,
        usage: {
          input: 10,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 110,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      stream.push({ type: 'start', partial });
      stream.push({ type: 'toolcall_delta', contentIndex: 0, delta: '{"path":"a.ts"', partial });
      stream.push({ type: 'done', reason: 'length', message: partial });
      return stream;
    };

    const runtime = { streamSimple: inner } as unknown as ModelRuntime;
    installToolCallRepair(runtime);

    const model = {
      id: 'm',
      api: 'openai-completions',
      provider: 'test',
    } as Model<Api>;
    const msg = await runtime
      .streamSimple(model, {
        tools: [{ name: 'read_file', description: 'read', parameters: {} }],
        messages: [],
      })
      .result();
    const call = msg.content[0] as ToolCall;
    expect(call.name).toBe('Read-File');
    expect(call.argumentsError).toBe('Invalid JSON');
  });

  it('repairToolCall leaves valid calls untouched', () => {
    const tc: ToolCall = {
      type: 'toolCall',
      id: 'call_ok',
      name: 'read_file',
      arguments: { path: 'a.ts' },
    };
    const res = repairToolCall(tc, '{"path":"a.ts"}', ['read_file']);
    expect(res).toEqual({ toolCall: tc, nameRepaired: false, argsRepaired: false });
  });
});
