import { SIDE_QUESTION_FORK_HEADER } from '@shared/btw';
import { describe, expect, it } from 'vitest';
import {
  conversationToSearchDoc,
  isDraftEmptyConversation,
  projectPrimaryConversations,
  recentConversations,
  sideQuestionOwnMessages,
} from './workspaceSearchDocs';

const conv = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  projectId: 'p1',
  started: true,
  createdAt: 0,
  messages: [] as { timestamp?: number }[],
  ...overrides,
});

describe('isDraftEmptyConversation', () => {
  it('重启后恢复、正文尚未加载的会话（有 sessionFile）不是空草稿', () => {
    expect(isDraftEmptyConversation(conv('c', { started: false, sessionFile: '/s.jsonl' }))).toBe(
      false
    );
  });

  it('未启动、无 sessionFile、无消息才是空草稿', () => {
    expect(isDraftEmptyConversation(conv('c', { started: false }))).toBe(true);
  });
});

describe('recentConversations', () => {
  const options = { scope: 'project' as const, currentProjectId: 'p1' };

  it('包含重启后恢复的会话，按最后活跃时间倒序', () => {
    const list = [
      conv('old', { lastActiveAt: 10 }),
      conv('restored', { started: false, sessionFile: '/s.jsonl', lastActiveAt: 30 }),
      conv('live', { messages: [{ timestamp: 20 }] }),
    ];
    expect(recentConversations(list, options).map((c) => c.id)).toEqual([
      'restored',
      'live',
      'old',
    ]);
  });

  it('排除空草稿、子会话、其他项目和归档；含归档范围才列归档', () => {
    const list = [
      conv('draft', { started: false }),
      conv('child', { parentId: 'root' }),
      conv('other', { projectId: 'p2' }),
      conv('archived', { archived: true }),
      conv('root'),
    ];
    expect(recentConversations(list, options).map((c) => c.id)).toEqual(['root']);
    expect(
      recentConversations(list, { ...options, scope: 'all-including-archived' }).map((c) => c.id)
    ).toEqual(['other', 'archived', 'root']);
  });

  it('默认最多 8 条', () => {
    const list = Array.from({ length: 12 }, (_, index) => conv(`c${index}`));
    expect(recentConversations(list, options)).toHaveLength(8);
  });

  it('排除支线提问（btwParentId），同时搜索文档保留 sideQuestionParentId', () => {
    const list = [conv('root'), conv('sq-1', { btwParentId: 'root' })];
    expect(recentConversations(list, options).map((c) => c.id)).toEqual(['root']);
    const doc = conversationToSearchDoc({
      conversationId: 'sq-1',
      projectId: 'p1',
      projectName: 'Demo',
      title: '缓存排查',
      lastActiveAt: 100,
      sideQuestionParentId: 'root',
      messages: [],
    });
    expect(doc.sideQuestionParentId).toBe('root');
  });

  it('sideQuestionOwnMessages 只保留分叉边界后的支线消息并剥离包装头，避免父会话关键词重复命中支线', () => {
    const messages = [
      {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: '父会话独有关键词 AlphaSecret' }],
      },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: '父会话回复' }] },
      {
        role: 'user' as const,
        content: [
          {
            type: 'text' as const,
            text: `<role>\nYou are answering a side question.\n</role>\n\n${SIDE_QUESTION_FORK_HEADER}支线独有提问 BetaTopic`,
          },
        ],
      },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: '支线回答' }] },
    ];
    const own = sideQuestionOwnMessages({
      btwParentId: 'root',
      btwBoundaryIndex: 2,
      messages,
    });
    expect(own).toHaveLength(2);
    const doc = conversationToSearchDoc({
      conversationId: 'sq-1',
      projectId: 'p1',
      projectName: 'Demo',
      title: 'Beta 支线',
      lastActiveAt: 100,
      sideQuestionParentId: 'root',
      messages: own,
    });
    const body = doc.fields.find((f) => f.field === 'body')?.text ?? '';
    expect(body).not.toContain('AlphaSecret');
    expect(body).not.toContain('<role>');
    expect(body).not.toContain(SIDE_QUESTION_FORK_HEADER);
    expect(body).toContain('BetaTopic');
    expect(body).toContain('支线回答');
  });

  it('projectPrimaryConversations 排除支线提问和已归档会话，避免切换项目时误选隐藏支线', () => {
    const list = [
      conv('root', { lastActiveAt: 10 }),
      conv('sq-newer', { btwParentId: 'root', lastActiveAt: 99 }),
      conv('archived', { archived: true, lastActiveAt: 200 }),
    ];
    expect(projectPrimaryConversations(list, 'p1').map((c) => c.id)).toEqual(['root']);
  });
});
