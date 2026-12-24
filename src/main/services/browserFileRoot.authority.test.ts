import { expect, it } from 'vitest';
import { pickBrowserFileRoot } from './browserFileRoot';

it('仅可信活动本地会话解析 cwd，拒绝 SSH、未知 kind 与错配 worktree', () => {
  const conversation = { projectId: 'p', lifecycle: 'active' };
  const project = { projectId: 'p', state: 'active', kind: 'local', canonicalPath: '/repo' };
  expect(pickBrowserFileRoot({ conversation, project })).toBe('/repo');
  expect(pickBrowserFileRoot({ conversation, project: { ...project, kind: undefined } })).toBe(
    '/repo'
  );
  expect(pickBrowserFileRoot({ project })).toBeNull();
  expect(pickBrowserFileRoot({ conversation, project: { ...project, kind: 'ssh' } })).toBeNull();
  expect(
    pickBrowserFileRoot({ conversation, project: { ...project, kind: 'unknown' } })
  ).toBeNull();
  expect(
    pickBrowserFileRoot({ conversation, project: { ...project, state: 'archived' } })
  ).toBeNull();
  expect(
    pickBrowserFileRoot({ conversation, project: { ...project, projectId: 'other' } })
  ).toBeNull();
  expect(
    pickBrowserFileRoot({ conversation, project, worktree: { projectId: 'other', path: '/other' } })
  ).toBeNull();
  expect(
    pickBrowserFileRoot({ conversation, project, worktree: { projectId: 'p', path: '/worktree' } })
  ).toBe('/worktree');
  const scratchId = '11111111-1111-4111-8111-111111111111';
  expect(
    pickBrowserFileRoot({
      conversation: { ...conversation, conversationId: scratchId },
      project: { ...project, kind: 'scratch', canonicalPath: '/data/scratch' },
      worktree: { projectId: 'p', path: '/data/scratch/other' },
    })
  ).toBe(`/data/scratch/${scratchId}`);
  expect(
    pickBrowserFileRoot({
      conversation,
      project: { ...project, kind: 'scratch', canonicalPath: '/data/scratch' },
    })
  ).toBeNull();
});

it('秘书与 Bot 工作区解析为项目根，非法 Bot 绑定仍拒绝', () => {
  const conversation = { projectId: 'p', lifecycle: 'active' };
  const project = { projectId: 'p', state: 'active', canonicalPath: '/workspace' };
  expect(pickBrowserFileRoot({ conversation, project: { ...project, kind: 'secretary' } })).toBe(
    '/workspace'
  );
  expect(
    pickBrowserFileRoot({
      conversation,
      project: { ...project, kind: 'secretary' },
      worktree: { projectId: 'p', path: '/worktree' },
    })
  ).toBe('/workspace');
  const botId = '33333333-3333-4333-8333-333333333333';
  expect(
    pickBrowserFileRoot({
      conversation: { ...conversation, bot: { botId, chatId: null } },
      project: { ...project, kind: 'bot-home' },
    })
  ).toBe('/workspace');
  expect(
    pickBrowserFileRoot({
      conversation: { ...conversation, bot: { botId: 'not-a-bot', chatId: null } },
      project: { ...project, kind: 'bot-home' },
    })
  ).toBeNull();
  expect(
    pickBrowserFileRoot({
      conversation: { ...conversation, bot: { botId, chatId: null } },
      project: { ...project, kind: 'bot-home' },
      worktree: { projectId: 'p', path: '/worktree' },
    })
  ).toBe('/workspace');
  expect(
    pickBrowserFileRoot({
      conversation: { ...conversation, bot: { botId, chatId: 'not-a-chat' } },
      project: { ...project, kind: 'bot-home' },
    })
  ).toBeNull();
});
