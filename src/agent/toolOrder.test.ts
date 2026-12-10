import {
  type Api,
  type Context,
  type Message,
  type Model,
  normalizeContext,
  type SystemMessage,
} from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { describe, expect, it, vi } from 'vitest';
import { installStableToolOrder, stableToolOrder } from './toolOrder';

const tool = (name: string) => ({ name, description: name, parameters: {} }) as never;
const names = (context: Context) => (context.tools ?? []).map((t) => t.name);
const addedNames = (message: Message | undefined) =>
  message?.role === 'system' ? (message.toolsAdded ?? []).map((t) => t.name) : [];
const removedNames = (message: Message | undefined) =>
  message?.role === 'system' ? (message.toolsRemoved ?? []).map((t) => t.name) : [];

const systemMsg = (overrides: Partial<SystemMessage> = {}): SystemMessage => ({
  role: 'system',
  content: '',
  timestamp: 0,
  ...overrides,
});

describe('stableToolOrder', () => {
  it('同一工具集合无论注册先后都序列化成同一顺序', () => {
    const a = stableToolOrder({
      messages: [],
      tools: [tool('read'), tool('mcp__b'), tool('mcp__a')],
    });
    const b = stableToolOrder({
      messages: [],
      tools: [tool('mcp__a'), tool('read'), tool('mcp__b')],
    });
    expect(names(a)).toEqual(['mcp__a', 'mcp__b', 'read']);
    expect(names(b)).toEqual(names(a));
  });

  it('已有序或无工具时原样返回，不复制上下文', () => {
    const sorted: Context = { messages: [], tools: [tool('a'), tool('b')] };
    expect(stableToolOrder(sorted)).toBe(sorted);
    const bare: Context = { messages: [] };
    expect(stableToolOrder(bare)).toBe(bare);
  });

  it('不改动调用方的上下文', () => {
    const context: Context = { messages: [], tools: [tool('b'), tool('a')] };
    stableToolOrder(context);
    expect(names(context)).toEqual(['b', 'a']);
  });

  it('pi 1.9 形状：messages[0].toolsAdded 无论注册先后都按名称稳定排序，且不改动其他字段', () => {
    const userMsg: Message = { role: 'user', content: 'hi', timestamp: 1 };
    const a = normalizeContext({
      messages: [
        systemMsg({
          content: 'base prompt',
          sections: { env: 'prod' },
          toolsAdded: [tool('codemode'), tool('read'), tool('mcp__b'), tool('mcp__a')],
          timestamp: 100,
        }),
        userMsg,
      ],
    });
    const b = normalizeContext({
      messages: [
        systemMsg({
          content: 'base prompt',
          sections: { env: 'prod' },
          toolsAdded: [tool('mcp__a'), tool('codemode'), tool('mcp__b'), tool('read')],
          timestamp: 100,
        }),
        userMsg,
      ],
    });

    const sortedA = stableToolOrder(a);
    const sortedB = stableToolOrder(b);

    expect(addedNames(sortedA.messages[0])).toEqual(['codemode', 'mcp__a', 'mcp__b', 'read']);
    expect(addedNames(sortedB.messages[0])).toEqual(addedNames(sortedA.messages[0]));
    expect(sortedA.messages[0]).toMatchObject({
      role: 'system',
      content: 'base prompt',
      sections: { env: 'prod' },
      timestamp: 100,
    });
    expect(sortedA.messages[1]).toBe(userMsg);
    // 不改动调用方的原始上下文
    expect(addedNames(a.messages[0])).toEqual(['codemode', 'read', 'mcp__b', 'mcp__a']);
  });

  it('中途 system delta 只在各自批次内排序，不重排已发过的历史前缀', () => {
    const user1: Message = { role: 'user', content: 'turn 1', timestamp: 1 };
    const user2: Message = { role: 'user', content: 'turn 2', timestamp: 3 };
    const context = normalizeContext({
      messages: [
        systemMsg({
          content: 'initial',
          toolsAdded: [tool('read'), tool('bash')],
          timestamp: 0,
        }),
        user1,
        systemMsg({
          content: 'mcp connected',
          toolsAdded: [tool('mcp__z'), tool('a_early'), tool('mcp__a')],
          toolsRemoved: [{ name: 'old_z' }, { name: 'old_a' }],
          timestamp: 2,
        }),
        user2,
      ],
    });

    const sorted = stableToolOrder(context);

    // 首条前缀工具只在首条内部排序，不会被中途新增的 a_early 打乱
    expect(addedNames(sorted.messages[0])).toEqual(['bash', 'read']);
    // 中途新增/移除的工具只在自己那条 delta 内排序
    expect(addedNames(sorted.messages[2])).toEqual(['a_early', 'mcp__a', 'mcp__z']);
    expect(removedNames(sorted.messages[2])).toEqual(['old_a', 'old_z']);
    // 非系统消息与系统消息正文不受影响
    expect(sorted.messages[0]).toMatchObject({ content: 'initial', timestamp: 0 });
    expect(sorted.messages[1]).toBe(user1);
    expect(sorted.messages[2]).toMatchObject({ content: 'mcp connected', timestamp: 2 });
    expect(sorted.messages[3]).toBe(user2);
    // 原始上下文未被改动
    expect(addedNames(context.messages[0])).toEqual(['read', 'bash']);
    expect(addedNames(context.messages[2])).toEqual(['mcp__z', 'a_early', 'mcp__a']);
    expect(removedNames(context.messages[2])).toEqual(['old_z', 'old_a']);
  });

  it('pi 1.9 形状下所有 system 消息已有序或无工具时原样返回，不复制上下文', () => {
    const sorted = normalizeContext({
      messages: [
        systemMsg({ content: 'sys', toolsAdded: [tool('a'), tool('b')] }),
        { role: 'user', content: 'hi', timestamp: 1 },
        systemMsg({
          content: '',
          toolsAdded: [tool('c')],
          toolsRemoved: [{ name: 'x' }, { name: 'y' }],
          timestamp: 2,
        }),
      ],
    });
    expect(stableToolOrder(sorted)).toBe(sorted);
  });

  it('同时存在顶层 context.tools 与 system.toolsAdded 时各自稳定排序', () => {
    const context: Context = {
      tools: [tool('top_b'), tool('top_a')],
      messages: [systemMsg({ content: 'sys', toolsAdded: [tool('msg_b'), tool('msg_a')] })],
    };
    const sorted = stableToolOrder(context);
    expect(names(sorted)).toEqual(['top_a', 'top_b']);
    expect(addedNames(sorted.messages[0])).toEqual(['msg_a', 'msg_b']);
  });
});

describe('installStableToolOrder', () => {
  it('runtime 的两个出口都按名称排序后再下发', () => {
    const seen: string[][] = [];
    const method = vi.fn((_m: Model<Api>, context: Context) => {
      seen.push(names(context));
      return undefined as never;
    });
    const runtime = { stream: method, streamSimple: method } as unknown as ModelRuntime;
    installStableToolOrder(runtime);
    const target = runtime as unknown as Record<'stream' | 'streamSimple', typeof method>;
    const context: Context = { messages: [], tools: [tool('z'), tool('a')] };
    target.stream({} as Model<Api>, context);
    target.streamSimple({} as Model<Api>, context);
    expect(seen).toEqual([
      ['a', 'z'],
      ['a', 'z'],
    ]);
  });

  it('pi 1.9 形状下 runtime 的两个出口都把 toolsAdded 排序后再下发', () => {
    const seenInitial: string[][] = [];
    const seenDelta: string[][] = [];
    const method = vi.fn((_m: Model<Api>, context: Context) => {
      seenInitial.push(addedNames(context.messages[0]));
      seenDelta.push(addedNames(context.messages[2]));
      return undefined as never;
    });
    const runtime = { stream: method, streamSimple: method } as unknown as ModelRuntime;
    installStableToolOrder(runtime);
    const target = runtime as unknown as Record<'stream' | 'streamSimple', typeof method>;
    const context = normalizeContext({
      messages: [
        systemMsg({ content: 'sys', toolsAdded: [tool('z'), tool('a')] }),
        { role: 'user', content: 'hi', timestamp: 1 },
        systemMsg({ content: '', toolsAdded: [tool('mcp__b'), tool('mcp__a')], timestamp: 2 }),
      ],
    });
    target.stream({} as Model<Api>, context);
    target.streamSimple({} as Model<Api>, context);
    expect(seenInitial).toEqual([
      ['a', 'z'],
      ['a', 'z'],
    ]);
    expect(seenDelta).toEqual([
      ['mcp__a', 'mcp__b'],
      ['mcp__a', 'mcp__b'],
    ]);
  });
});
