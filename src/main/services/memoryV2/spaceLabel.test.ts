import { describe, expect, it } from 'vitest';
import { createMemorySpaceLabeler, type MemorySpaceLabelSources } from './spaceLabel';

function labeler(overrides: Partial<MemorySpaceLabelSources> = {}) {
  return createMemorySpaceLabeler({
    settingsProjects: [],
    registryProjects: [],
    secretaryName: () => undefined,
    botName: () => undefined,
    chatTitle: () => undefined,
    ...overrides,
  });
}

describe('createMemorySpaceLabeler', () => {
  it('项目别名优先，没有别名用设置名，只有注册表时用目录名', () => {
    const label = labeler({
      settingsProjects: [
        { id: 'alias', name: 'repo', path: '/work/repo', alias: '线上' },
        { id: 'named', name: 'enso-code', path: '/work/enso-code' },
        { id: 'pathed', name: '/work/from-path', path: '/work/from-path' },
        { id: 'home', name: 'Bot Workspace', path: '/bots/home' },
      ],
      registryProjects: [
        { projectId: 'alias', canonicalPath: '/other/basename-should-not-win' },
        { projectId: 'named', canonicalPath: '/other/nope' },
        { projectId: 'only-reg', canonicalPath: '/repos/canonical-app' },
        { projectId: 'win', canonicalPath: 'C:\\src\\win-app' },
        { projectId: 'home', canonicalPath: '/hidden/bot', kind: 'bot-home' },
        { projectId: 'orphan-home', canonicalPath: '/hidden/orphan', kind: 'bot-home' },
      ],
    });

    expect(label('proj:alias')).toBe('线上');
    expect(label('proj:named')).toBe('enso-code');
    expect(label('proj:pathed')).toBe('from-path');
    expect(label('proj:only-reg')).toBe('canonical-app');
    expect(label('proj:win')).toBe('win-app');
    expect(label('proj:home')).toBe('Bot Workspace');
    expect(label('proj:orphan-home')).toBe('proj:orphan-home');
  });

  it('global 显示全局，未知项目和未知前缀保持原始 id', () => {
    const label = labeler();
    expect(label('global')).toBe('全局');
    expect(label('proj:gone')).toBe('proj:gone');
    expect(label('weird:x')).toBe('weird:x');
  });

  it('秘书有名字用名字，没有名字用秘书；临时会话固定文案', () => {
    const label = labeler({
      settingsProjects: [
        { id: 'sec', name: 'Should Not Show', path: '/s' },
        { id: 'scratch-1', name: 'Also Hidden', path: '/tmp' },
      ],
      registryProjects: [
        { projectId: 'sec', canonicalPath: '/s', kind: 'secretary' },
        { projectId: 'sec-blank', canonicalPath: '/s2', kind: 'secretary' },
        { projectId: 'sec-missing', canonicalPath: '/s3', kind: 'secretary' },
        { projectId: 'scratch-1', canonicalPath: '/tmp/scratch/abc', kind: 'scratch' },
      ],
      secretaryName: (id) => (id === 'sec' ? '  小助  ' : id === 'sec-blank' ? '   ' : undefined),
    });

    expect(label('proj:sec')).toBe('小助');
    expect(label('proj:sec-blank')).toBe('秘书');
    expect(label('proj:sec-missing')).toBe('秘书');
    expect(label('proj:scratch-1')).toBe('临时会话');
  });

  it('成员和群找到非空名字才加前缀，否则显示原始空间 id', () => {
    const label = labeler({
      botName: (id) => (id === 'alive' ? ' Alice ' : id === 'blank' ? '  ' : undefined),
      chatTitle: (id) => (id === 'dev' ? '研发群' : id === 'blank' ? '' : undefined),
    });

    expect(label('bot:alive')).toBe('成员：Alice');
    expect(label('bot:gone')).toBe('bot:gone');
    expect(label('bot:blank')).toBe('bot:blank');
    expect(label('chat:dev')).toBe('群：研发群');
    expect(label('chat:gone')).toBe('chat:gone');
    expect(label('chat:blank')).toBe('chat:blank');
  });

  it('脏 settingsProjects 不抛，缺名字的条目被跳过', () => {
    const junk: unknown[] = [
      null,
      undefined,
      'nope',
      1,
      { id: 'p' },
      [
        null,
        1,
        'x',
        { id: 'p1' },
        { name: 'orphan' },
        { id: 'blank', name: '  ' },
        { id: 'good', name: ' Good ', path: '/work/Good', alias: '   ' },
      ],
    ];

    for (const settingsProjects of junk) {
      const label = labeler({ settingsProjects });
      expect(label('proj:p1')).toBe('proj:p1');
      expect(label('proj:blank')).toBe('proj:blank');
      expect(label('global')).toBe('全局');
      expect(label('proj:good').length).toBeGreaterThan(0);
    }

    const mixed = labeler({ settingsProjects: junk.at(-1) });
    expect(mixed('proj:good')).toBe('Good');
    expect(mixed('proj:blank')).toBe('proj:blank');
  });
});
