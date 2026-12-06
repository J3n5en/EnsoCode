import { describe, expect, it, vi } from 'vitest';
import {
  runSkillMenuAction,
  type SkillMenuNotice,
  type SkillMenuPorts,
  skillDocumentErrorText,
  skillMenuItems,
} from './skillMenu';

const skill = { id: 'skill-1', name: 'my-skill' };
const filePath = '/home/u/.agents/skills/my-skill/SKILL.md';

function ports(overrides: Partial<SkillMenuPorts> = {}) {
  const notices: SkillMenuNotice[] = [];
  const base: SkillMenuPorts = {
    copy: vi.fn(async () => true),
    readDocument: vi.fn(async () => ({ ok: true as const, filePath, body: '# 技能\n' })),
    reveal: vi.fn(async () => ({ ok: true as const })),
    notify: (notice) => notices.push(notice),
    openPreview: vi.fn(),
  };
  return { ports: { ...base, ...overrides }, notices, base };
}

describe('Skills 右键菜单条目', () => {
  it('四项按约定顺序给出，文案走 t()', () => {
    expect(
      skillMenuItems({
        t: (key) => key,
        revealLabel: 'Reveal in Finder',
        previewOpen: false,
      }).map((item) => item.id)
    ).toEqual(['copySlug', 'copyPath', 'preview', 'reveal']);
  });

  it('预览开着时第三项变成收起预览', () => {
    const labels = (previewOpen: boolean) =>
      skillMenuItems({ t: (key) => key, revealLabel: 'Reveal', previewOpen })[2].label;
    expect(labels(false)).toBe('Preview SKILL.md');
    expect(labels(true)).toBe('Hide preview');
  });
});

describe('Skills 右键菜单动作', () => {
  it('复制 slug 传的是技能的标识名', async () => {
    const copy = vi.fn(async () => true);
    const { ports: p, notices } = ports({ copy });
    await runSkillMenuAction('copySlug', skill, p);
    expect(copy).toHaveBeenCalledWith('my-skill');
    expect(notices).toEqual([{ kind: 'copied' }]);
  });

  it('复制失败有提示，不静默', async () => {
    const { ports: p, notices } = ports({ copy: vi.fn(async () => false) });
    await runSkillMenuAction('copySlug', skill, p);
    expect(notices).toEqual([{ kind: 'copy-failed' }]);
  });

  it('复制路径用 Main 返回的 filePath，不拼 renderer 里的目录', async () => {
    const readDocument = vi.fn(async () => ({
      ok: true as const,
      filePath: `/from-main/${skill.id}/SKILL.md`,
      body: '正文',
    }));
    const copy = vi.fn(async () => true);
    await runSkillMenuAction('copyPath', skill, ports({ readDocument, copy }).ports);
    expect(readDocument).toHaveBeenCalledWith('skill-1');
    expect(copy).toHaveBeenCalledWith('/from-main/skill-1/SKILL.md');
  });

  it('读不到 SKILL.md 时不复制，给出原因', async () => {
    const copy = vi.fn(async () => true);
    const { ports: p, notices } = ports({
      readDocument: vi.fn(async () => ({ ok: false as const, error: 'missing' as const })),
      copy,
    });
    await runSkillMenuAction('copyPath', skill, p);
    expect(copy).not.toHaveBeenCalled();
    expect(notices).toEqual([{ kind: 'document-error', error: 'missing' }]);
  });

  it('预览读的是同一份 SKILL.md，正文交给调用方渲染', async () => {
    const openPreview = vi.fn();
    await runSkillMenuAction('preview', skill, ports({ openPreview }).ports);
    expect(openPreview).toHaveBeenCalledWith(skill, '# 技能\n');
  });

  it('在文件管理器中显示成功时不打扰用户', async () => {
    const reveal = vi.fn(async () => ({ ok: true as const }));
    const { ports: p, notices } = ports({ reveal });
    await runSkillMenuAction('reveal', skill, p);
    expect(reveal).toHaveBeenCalledWith('skill-1');
    expect(notices).toEqual([]);
  });

  it('被 Main 拒绝时给出错误提示', async () => {
    const { ports: p, notices } = ports({
      reveal: vi.fn(async () => ({ ok: false as const, error: 'invalid-path' })),
    });
    await runSkillMenuAction('reveal', skill, p);
    expect(notices).toEqual([{ kind: 'reveal-failed', error: 'invalid-path' }]);
  });
});

describe('读 SKILL.md 失败的文案', () => {
  it('每种原因都有可读的 key', () => {
    const t = (key: string) => key;
    expect(skillDocumentErrorText('missing', t)).toBe('This skill has no SKILL.md');
    expect(skillDocumentErrorText('too-large', t)).toBe('SKILL.md is too large to show');
    expect(skillDocumentErrorText('not-found', t)).toBe('This skill is no longer in the list');
    expect(skillDocumentErrorText('unreadable', t)).toBe('Could not read SKILL.md');
  });
});
