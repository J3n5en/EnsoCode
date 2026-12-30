import type { AgentSessionCustomEntry, ProjectedMessage } from '@shared/types/agent';
import { describe, expect, it } from 'vitest';
import {
  addSideQuestionAnnotation,
  BTW_SNAPSHOT_LIMIT,
  btwTabTitle,
  buildSideQuestionFirstMessage,
  buildSideQuestionPromotedNote,
  buildSideQuestionRolePrompt,
  canPromoteSideQuestion,
  detectBtwCommand,
  formatBtwHandoff,
  formatSideQuestionHandoff,
  isBtwIsolationPrompt,
  isSideQuestionRolePrompt,
  lastAssistantText,
  parseBtwAbortRequest,
  parseBtwDisposeRequest,
  parseBtwPromptRequest,
  parseBtwSpawnRequest,
  pruneDanglingSideQuestions,
  readSideQuestionBoundaryIndex,
  removeSideQuestionAnnotation,
  renameSideQuestionAnnotation,
  resolveSideQuestionTitle,
  SIDE_QUESTION_FORK_HEADER,
  SIDE_QUESTION_PROMOTED_NOTE,
  SIDE_QUESTION_READONLY_GUARDRAIL,
  SIDE_QUESTION_SYSTEM_DIRECTIVE,
  sanitizeSideQuestionTitle,
  snapshotMainConversation,
  stripBtwIncrementalContext,
  stripSideQuestionWrapper,
} from './btw';
import { formatQuoteBlock, INLINE_QUOTE_REF, quoteFromMatch, quotesAsMarkdown } from './quoteBlock';

const msg = (
  role: ProjectedMessage['role'],
  text: string,
  extra: Partial<ProjectedMessage> = {}
): ProjectedMessage => ({
  role,
  content: [{ type: 'text', text }],
  ...extra,
});

describe('snapshotMainConversation', () => {
  it('按窗口只取最后 N 条非空 user/assistant 文本，跳过 toolResult 与空消息', () => {
    const messages: ProjectedMessage[] = [
      msg('user', '第 0 条'),
      msg('toolResult', '不应出现'),
      { role: 'assistant', content: [{ type: 'toolCall', id: '1', name: 'read', arguments: {} }] },
      ...Array.from({ length: BTW_SNAPSHOT_LIMIT }, (_, i) =>
        msg(i % 2 === 0 ? 'user' : 'assistant', `第 ${i + 1} 条`)
      ),
    ];
    const text = snapshotMainConversation(messages);
    expect(text).not.toContain('第 0 条');
    expect(text).not.toContain('不应出现');
    expect(text).toContain('第 1 条');
    expect(text).toContain(`第 ${BTW_SNAPSHOT_LIMIT} 条`);
  });
});

describe('buildSideQuestionRolePrompt / isSideQuestionRolePrompt', () => {
  it('包含 Antigravity 只读护栏且不写死工具名，可选附带 scratch 目录隔离', () => {
    const base = buildSideQuestionRolePrompt();
    expect(base).toContain(SIDE_QUESTION_SYSTEM_DIRECTIVE);
    expect(base).toContain(SIDE_QUESTION_READONLY_GUARDRAIL);
    expect(isSideQuestionRolePrompt(base)).toBe(true);
    expect(isBtwIsolationPrompt(base)).toBe(true);

    const withScratch = buildSideQuestionRolePrompt({
      artifactDir: '/tmp/side-scratch',
      parentArtifactDir: '/tmp/parent-scratch',
    });
    expect(withScratch).toContain('/tmp/side-scratch');
    expect(withScratch).toContain('/tmp/parent-scratch');
    expect(isSideQuestionRolePrompt(withScratch)).toBe(true);
  });

  it('兼容识别旧版隔离提示，普通文本返回 false', () => {
    expect(
      isSideQuestionRolePrompt(
        'You are a side conversation attached to a coding session. The main agent cannot see this thread. Do not continue the main task unless the user asks you to. Follow the same tool and skill constraints as the main session. Do not spawn subagents, coworkers, or workflows. Answer the user directly.'
      )
    ).toBe(true);
    expect(isSideQuestionRolePrompt('请帮我看看 auth.ts')).toBe(false);
  });
});

describe('buildSideQuestionFirstMessage / stripSideQuestionWrapper', () => {
  it('首条消息加上分叉头，展示时完整剥离；支持可选父文本快照兜底', () => {
    const wrapped = buildSideQuestionFirstMessage('这个函数是干嘛的？');
    expect(wrapped).toBe(`${SIDE_QUESTION_FORK_HEADER}这个函数是干嘛的？`);
    expect(stripSideQuestionWrapper(wrapped)).toBe('这个函数是干嘛的？');
    expect(stripBtwIncrementalContext(wrapped)).toBe('这个函数是干嘛的？');

    const withFallback = buildSideQuestionFirstMessage('继续看', {
      fallbackSnapshot: 'User: hello\nAssistant: world',
    });
    expect(withFallback).toContain('<parent-conversation>');
    expect(stripSideQuestionWrapper(withFallback)).toBe('继续看');
  });

  it('兼容剥离旧版 <main-conversation-updates> 增量块，不误伤普通问题', () => {
    const legacy =
      '<main-conversation-updates>\nUser: 改了 auth.ts\n</main-conversation-updates>\n\n有问题吗？';
    expect(stripSideQuestionWrapper(legacy)).toBe('有问题吗？');
    expect(stripSideQuestionWrapper('User: 这是我自己的提问')).toBe('User: 这是我自己的提问');
  });
});

describe('buildSideQuestionPromotedNote', () => {
  it('包含转正解锁提示，并按需附带丢弃子代理/后台任务说明', () => {
    expect(buildSideQuestionPromotedNote()).toBe(SIDE_QUESTION_PROMOTED_NOTE);
    const full = buildSideQuestionPromotedNote({
      discardedSubagents: true,
      discardedTasks: true,
    });
    expect(full).toContain(SIDE_QUESTION_PROMOTED_NOTE);
    expect(full).toContain('Subagents started in the side question');
    expect(full).toContain('Background tasks started in the side question');
  });
});

describe('detectBtwCommand', () => {
  it('识别前缀 /btw（不区分大小写）、空参数、多行与前导 quote 块', () => {
    expect(detectBtwCommand('/btw 这个参数什么意思？')).toEqual({
      question: '这个参数什么意思？',
    });
    expect(detectBtwCommand('/BTW   explain cache')).toEqual({ question: 'explain cache' });
    expect(detectBtwCommand('  /btw  ')).toEqual({ question: '' });
    expect(detectBtwCommand('/btw\n第一行\n第二行')).toEqual({ question: '第一行\n第二行' });
    expect(detectBtwCommand('<quote>\nconst x = 1;\n</quote>\n/btw 为什么是 1？')).toEqual({
      question: '<quote>\nconst x = 1;\n</quote>\n为什么是 1？',
    });
  });

  it('拒绝 /btwfoo 与非开头位置的 /btw', () => {
    expect(detectBtwCommand('/btwfoo bar')).toBeNull();
    expect(detectBtwCommand('顺便 /btw 问一下')).toBeNull();
    expect(detectBtwCommand('')).toBeNull();
  });
});

describe('annotations & title helpers', () => {
  it('维护父会话 sideQuestionIds / sideQuestionTitles 的增删改与孤儿清理', () => {
    let ann = addSideQuestionAnnotation(undefined, 'sq-1', '  为什么超时？\n第二行  ');
    expect(ann).toEqual({
      sideQuestionIds: ['sq-1'],
      sideQuestionTitles: { 'sq-1': '为什么超时？ 第二行' },
    });

    ann = addSideQuestionAnnotation(ann, 'sq-2', '缓存命中率');
    expect(ann.sideQuestionIds).toEqual(['sq-1', 'sq-2']);

    ann = renameSideQuestionAnnotation(ann, 'sq-1', '登录超时排查');
    expect(ann.sideQuestionTitles['sq-1']).toBe('登录超时排查');
    expect(resolveSideQuestionTitle(ann, 'sq-1', '旧标题', '默认')).toBe('登录超时排查');
    expect(resolveSideQuestionTitle(ann, 'sq-3', '仅支线标题', '默认')).toBe('仅支线标题');
    expect(resolveSideQuestionTitle(ann, 'sq-4', '', '默认')).toBe('默认');

    const pruned = pruneDanglingSideQuestions(ann, new Set(['sq-2']));
    expect(pruned).toEqual({
      sideQuestionIds: ['sq-2'],
      sideQuestionTitles: { 'sq-2': '缓存命中率' },
    });

    const removed = removeSideQuestionAnnotation(ann, 'sq-1');
    expect(removed.sideQuestionIds).toEqual(['sq-2']);
    expect(removed.sideQuestionTitles['sq-1']).toBeUndefined();
  });

  it('sanitizeSideQuestionTitle 折叠空白并截断超长标题；btwTabTitle 剥离包装头', () => {
    expect(sanitizeSideQuestionTitle('a'.repeat(200)).length).toBeLessThanOrEqual(80);
    expect(btwTabTitle(buildSideQuestionFirstMessage('检查缓存'))).toBe('检查缓存');
  });

  it('readSideQuestionBoundaryIndex 读取最新的 side-question-boundary 偏移', () => {
    const entries: AgentSessionCustomEntry[] = [
      {
        kind: 'side-question-boundary',
        parentConversationId: 'p1',
        inheritedMessageCount: 6,
        at: 1,
      },
      {
        kind: 'side-question-boundary',
        parentConversationId: 'p1',
        inheritedMessageCount: 10,
        at: 2,
      },
    ];
    expect(readSideQuestionBoundaryIndex(entries)).toBe(10);
    expect(readSideQuestionBoundaryIndex([])).toBeUndefined();
  });
});

describe('canPromoteSideQuestion', () => {
  it('按运行态、排队态、父归档、空支线与合法态准确判定', () => {
    expect(canPromoteSideQuestion({ btw: {} })).toEqual({ ok: false, reason: 'not-side-question' });
    expect(
      canPromoteSideQuestion({
        btw: { btwParentId: 'p1', status: 'running', started: true, messages: [msg('user', 'a')] },
      })
    ).toEqual({ ok: false, reason: 'running' });
    expect(
      canPromoteSideQuestion({
        btw: {
          btwParentId: 'p1',
          status: 'idle',
          started: true,
          queuedMessages: [{}],
          messages: [msg('user', 'a')],
        },
      })
    ).toEqual({ ok: false, reason: 'queued' });
    expect(
      canPromoteSideQuestion({
        btw: { btwParentId: 'p1', status: 'idle', started: true, messages: [msg('user', 'a')] },
        parent: { archived: true },
      })
    ).toEqual({ ok: false, reason: 'parent-archived' });
    expect(
      canPromoteSideQuestion({
        btw: {
          btwParentId: 'p1',
          status: 'idle',
          started: false,
          messages: [],
        },
      })
    ).toEqual({ ok: false, reason: 'empty' });
    expect(
      canPromoteSideQuestion({
        btw: {
          btwParentId: 'p1',
          status: 'idle',
          started: false,
          sessionFile: '/tmp/sq.jsonl',
          messages: [],
        },
      })
    ).toEqual({ ok: true });
  });
});

describe('formatSideQuestionHandoff', () => {
  it('跳过继承前缀，提取 Q / 工具摘要 / A 并生成带 sideQuestionId 的 QuoteBlock', () => {
    const messages: ProjectedMessage[] = [
      msg('user', '父消息'),
      msg('assistant', '父回复'),
      msg('user', buildSideQuestionFirstMessage('缓存怎么算？')),
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'src/cache.ts' } },
          { type: 'text', text: '命中率按 cacheRead / total 计算。' },
        ],
      },
    ];
    const handoff = formatSideQuestionHandoff({
      messages,
      sideQuestionId: 'sq-1',
      title: '缓存计算',
      boundaryIndex: 2,
    });
    expect(handoff).not.toBeNull();
    expect(handoff?.body).not.toContain('父消息');
    expect(handoff?.body).toContain('**Q:** 缓存怎么算？');
    expect(handoff?.body).toContain('- Viewed src/cache.ts');
    expect(handoff?.body).toContain('命中率按 cacheRead / total 计算。');
    expect(handoff?.quote).toEqual({
      text: handoff?.body,
      sideQuestionId: 'sq-1',
      sideQuestionTitle: '缓存计算',
    });
  });

  it('无支线自身内容时返回 null', () => {
    expect(
      formatSideQuestionHandoff({
        messages: [msg('user', '父消息')],
        sideQuestionId: 'sq-1',
        boundaryIndex: 1,
      })
    ).toBeNull();
  });

  it('将支线用户消息里嵌套的 <quote> 标签转为 Markdown 引用，避免在 handoff 摘要中裸露标签', () => {
    const result = formatSideQuestionHandoff({
      messages: [
        msg('user', '<quote>\n热分叉优先 + 冷回退\n</quote>\n切模型会丢上下文吗？'),
        msg('assistant', '不会，会从父 jsonl 回退。'),
      ],
      sideQuestionId: 'sq-nested',
      title: '回退细节',
    });
    expect(result).not.toBeNull();
    expect(result?.body).not.toContain('<quote>');
    expect(result?.body).not.toContain('</quote>');
    expect(result?.body).toContain('> 热分叉优先 + 冷回退');
    expect(result?.body).toContain('切模型会丢上下文吗？');
    expect(result?.body).toContain('不会，会从父 jsonl 回退。');
  });
});

describe('lastAssistantText & formatBtwHandoff', () => {
  it('取最后一条非空 assistant 文本，跳过空白和用户消息', () => {
    expect(
      lastAssistantText([msg('assistant', '第一条'), msg('user', '追问'), msg('assistant', '   ')])
    ).toBe('第一条');
    expect(formatBtwHandoff('结论 A')).toContain('结论 A');
    expect(formatBtwHandoff('   ')).toBe('');
  });
});

describe('IPC request parsers', () => {
  it('校验 spawn 请求并支持 resumeFile 与可选空 rolePrompt', () => {
    expect(parseBtwSpawnRequest(null)).toBeNull();
    expect(
      parseBtwSpawnRequest({
        sessionId: 'sq-1',
        parentConversationId: 'p-1',
        providerId: 'openai',
        modelId: 'gpt-5',
        rolePrompt: '',
        resumeFile: '/tmp/sq-1.jsonl',
      })
    ).toMatchObject({
      sessionId: 'sq-1',
      parentConversationId: 'p-1',
      resumeFile: '/tmp/sq-1.jsonl',
      rolePrompt: '',
    });
    expect(
      parseBtwSpawnRequest({
        sessionId: 'sq-1',
        parentConversationId: 'p-1',
        providerId: 'openai',
        modelId: 'gpt-5',
        rolePrompt: '',
      })
    ).toBeNull();
  });

  it('校验 prompt / abort / dispose 请求', () => {
    expect(
      parseBtwPromptRequest({
        requestId: 'r1',
        conversationId: 'c1',
        systemPrompt: 's',
        userText: 'hi',
      })
    ).not.toBeNull();
    expect(parseBtwAbortRequest({ requestId: 'r1' })).toEqual({ requestId: 'r1' });
    expect(parseBtwDisposeRequest({ sessionId: 'sq-1' })).toEqual({ sessionId: 'sq-1' });
    expect(parseBtwDisposeRequest({ sessionId: 'sq-1', sessionFile: ' /tmp/sq-1.jsonl ' })).toEqual(
      {
        sessionId: 'sq-1',
        sessionFile: '/tmp/sq-1.jsonl',
      }
    );
    expect(parseBtwDisposeRequest({ sessionId: 'sq-1', sessionFile: '   ' })).toBeNull();
  });
});

describe('side-question QuoteBlock round-trip', () => {
  it('保留 sideQuestionId / sideQuestionTitle 并在 markdown 渲染中附带支线标注', () => {
    const formatted = formatQuoteBlock({
      text: '**Q:** 为什么慢？\n\n因为重复读盘。',
      sideQuestionId: 'sq-99',
      sideQuestionTitle: '排查 "慢" 问题\n换行',
    });
    const matches = [...formatted.matchAll(INLINE_QUOTE_REF)];
    expect(matches).toHaveLength(1);
    expect(quoteFromMatch(matches[0]!)).toEqual({
      text: '**Q:** 为什么慢？\n\n因为重复读盘。',
      sideQuestionId: 'sq-99',
      sideQuestionTitle: '排查 "慢" 问题 换行',
    });
    const md = quotesAsMarkdown(formatted);
    expect(md).toContain('> Side question (conversation sq-99): 排查 "慢" 问题 换行');
    expect(md).toContain('> **Q:** 为什么慢？');
  });
});
