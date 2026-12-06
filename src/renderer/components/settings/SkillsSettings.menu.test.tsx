import type { SkillEntry } from '@shared/types';
import { parseHTML } from 'linkedom';
import {
  act,
  cloneElement,
  createContext,
  type ReactElement,
  type ReactNode,
  useContext,
  useState,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findNestedBoxes } from './kit/boxes';
import { SkillsSettings } from './SkillsSettings';

const harness = vi.hoisted(() => ({
  copyText: vi.fn(async () => true),
  toast: vi.fn(),
  readSkillDocument: vi.fn(),
  revealSkillFile: vi.fn(async () => ({ ok: true as const })),
  skillOccupancy: vi.fn(async () => []),
  skills: [] as SkillEntry[],
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/copyText', () => ({ copyText: harness.copyText }));
vi.mock('@/components/ui/toast', () => ({ addToast: harness.toast }));
// 预览面板的真实渲染由 SkillPreviewPanel.test.tsx 覆盖，这里只看接线
vi.mock('@/components/chat/Markdown', () => ({
  Markdown: ({ text }: { text: string }) => <span data-test-markdown="">{text}</span>,
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: Record<string, unknown>) => unknown) =>
    select({
      skills: harness.skills,
      disabledBuiltinSkills: [],
      toggleBuiltinSkill: vi.fn(),
      updateSkill: vi.fn(),
      setSkillsEnabled: vi.fn(),
      removeSkill: vi.fn(),
      loadLocalSkills: false,
      setLoadLocalSkills: vi.fn(),
      loadHarnessAssets: false,
      setLoadHarnessAssets: vi.fn(),
    }),
}));
// 有状态的右键菜单桩：右键只拦下列表行，点击条目把 id 交给回调
vi.mock('@/components/ui/context-menu', () => {
  const State = createContext({ open: false, show: () => {} });
  return {
    ContextMenu: ({ children }: { children?: ReactNode }) => {
      const [open, setOpen] = useState(false);
      return (
        <State.Provider value={{ open, show: () => setOpen(true) }}>{children}</State.Provider>
      );
    },
    ContextMenuTrigger: ({ render, children }: { render: ReactElement; children?: ReactNode }) => {
      const { show } = useContext(State);
      return cloneElement(
        render as ReactElement<{ onContextMenu: (event: Event) => void }>,
        {
          onContextMenu: (event: Event) => {
            event.preventDefault();
            show();
          },
        },
        children
      );
    },
    ContextMenuPopup: ({ children }: { children?: ReactNode }) =>
      useContext(State).open ? <span role="menu">{children}</span> : null,
    ContextMenuItem: ({
      children,
      onClick,
      ...rest
    }: { children?: ReactNode; onClick: () => void } & Record<string, unknown>) => (
      <button type="button" role="menuitem" onClick={onClick} {...rest}>
        {children}
      </button>
    ),
  };
});

let root: Root;
let container: HTMLElement;

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)));

async function click(selector: string, type = 'click') {
  const element = container.querySelector(selector);
  expect(element, selector).not.toBeNull();
  await act(async () => {
    element?.dispatchEvent(new window.Event(type, { bubbles: true, cancelable: true }));
  });
  await settle();
}

beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('navigator', { userAgent: 'Linux', clipboard: { writeText: vi.fn() } });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // base-ui 的 Button/Switch 在 effect 里判 HTMLElement，node 环境要显式挂上
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('Node', dom.window.Node);
  vi.stubGlobal('DocumentFragment', dom.window.DocumentFragment);
  Object.assign(dom.window, {
    electronAPI: {
      assets: {
        readSkillDocument: harness.readSkillDocument,
        revealSkillFile: harness.revealSkillFile,
        skillOccupancy: harness.skillOccupancy,
      },
    },
  });
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
  vi.clearAllMocks();
  harness.copyText.mockResolvedValue(true);
  harness.revealSkillFile.mockResolvedValue({ ok: true });
  harness.readSkillDocument.mockResolvedValue({
    ok: true,
    filePath: '/home/u/.agents/skills/my-skill.v2/SKILL.md',
    body: '# 正文\n',
  });
  harness.skills = [
    {
      id: 'skill-1',
      name: 'my-skill.v2',
      description: '演示用的技能',
      path: '/home/u/.agents/skills/my-skill.v2',
      source: 'Claude Code',
      enabled: true,
    },
  ];
  await act(async () => root.render(<SkillsSettings />));
  await settle();
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('Skills 列表右键菜单', () => {
  it('只有列表行上的右键才弹菜单', async () => {
    // 页面别处（这里是标题区）不挂触发器，右键什么也不发生
    await click('[data-slot="settings-page"]', 'contextmenu');
    expect(container.querySelector('[role="menu"]')).toBeNull();

    await click('[data-settings-row="skills.skill-1"]', 'contextmenu');
    const labels = [...container.querySelectorAll('[role="menuitem"]')].map(
      (item) => item.textContent
    );
    expect(labels).toEqual([
      'Copy slug',
      'Copy Path',
      'Preview SKILL.md',
      'Open Containing Folder',
    ]);
  });

  it('复制 slug 传的是技能标识名', async () => {
    await click('[data-settings-row="skills.skill-1"]', 'contextmenu');
    await click('[data-skill-menu-action="copySlug"]');
    expect(harness.copyText).toHaveBeenCalledWith('my-skill.v2');
    expect(harness.toast).toHaveBeenCalledWith({ type: 'success', title: 'Copied' });
  });

  it('复制路径用 Main 返回的绝对路径', async () => {
    await click('[data-settings-row="skills.skill-1"]', 'contextmenu');
    await click('[data-skill-menu-action="copyPath"]');
    expect(harness.readSkillDocument).toHaveBeenCalledWith('skill-1');
    expect(harness.copyText).toHaveBeenCalledWith('/home/u/.agents/skills/my-skill.v2/SKILL.md');
  });

  it('预览把 SKILL.md 正文渲染在面板里，再点一次收起', async () => {
    await click('[data-settings-row="skills.skill-1"]', 'contextmenu');
    await click('[data-skill-menu-action="preview"]');
    expect(container.querySelector('[data-enso="skill-preview"]')).not.toBeNull();
    expect(container.querySelector('[data-test-markdown]')?.textContent).toBe('# 正文\n');
    // 预览区不是卡片套卡片：设置页内容已经在主区那层框里
    expect(findNestedBoxes(container)).toEqual([]);

    await click('[data-settings-row="skills.skill-1"]', 'contextmenu');
    expect(
      [...container.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)
    ).toContain('Hide preview');
    await click('[data-skill-menu-action="preview"]');
    expect(container.querySelector('[data-enso="skill-preview"]')).toBeNull();
  });

  it('在文件管理器中显示走 Main 的校验入口', async () => {
    await click('[data-settings-row="skills.skill-1"]', 'contextmenu');
    await click('[data-skill-menu-action="reveal"]');
    expect(harness.revealSkillFile).toHaveBeenCalledWith('skill-1', undefined);
    expect(harness.toast).not.toHaveBeenCalled();
  });

  it('读不到 SKILL.md 时给出可读提示并弹回错误 toast', async () => {
    harness.readSkillDocument.mockResolvedValue({ ok: false, error: 'missing' });
    await click('[data-settings-row="skills.skill-1"]', 'contextmenu');
    await click('[data-skill-menu-action="copyPath"]');
    expect(harness.copyText).not.toHaveBeenCalled();
    expect(harness.toast).toHaveBeenCalledWith({
      type: 'error',
      title: 'This skill has no SKILL.md',
    });
  });

  it('预览面板的关闭按钮收起预览', async () => {
    await click('[data-settings-row="skills.skill-1"]', 'contextmenu');
    await click('[data-skill-menu-action="preview"]');
    expect(container.querySelector('[data-enso="skill-preview"]')).not.toBeNull();
    await click('[aria-label="Close preview"]');
    expect(container.querySelector('[data-enso="skill-preview"]')).toBeNull();
  });

  it('IPC 直接失败时也有提示，不静默', async () => {
    harness.readSkillDocument.mockRejectedValue(new Error('ipc down'));
    await click('[data-settings-row="skills.skill-1"]', 'contextmenu');
    await click('[data-skill-menu-action="copyPath"]');
    expect(harness.toast).toHaveBeenCalledWith({
      type: 'error',
      title: 'Could not complete the skill action',
    });
  });
});
