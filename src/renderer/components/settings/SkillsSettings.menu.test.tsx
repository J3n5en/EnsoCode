import type { SkillEntry } from '@shared/types';
import { parseHTML } from 'linkedom';
import {
  act,
  type ChangeEvent,
  type ComponentProps,
  cloneElement,
  createContext,
  type MouseEvent,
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
  readSkillConfig: vi.fn(
    async (): Promise<{ ok: true; content: string } | { ok: false; error: string }> => ({
      ok: true,
      content: '',
    })
  ),
  writeSkillConfig: vi.fn(
    async (): Promise<{ ok: true; bytes: number } | { ok: false; error: string }> => ({
      ok: true,
      bytes: 0,
    })
  ),
  revealSkillFile: vi.fn(async () => ({ ok: true as const })),
  skillOccupancy: vi.fn(async () => []),
  toggleBuiltinSkill: vi.fn(),
  updateSkill: vi.fn(),
  setSkillsEnabled: vi.fn(),
  removeSkill: vi.fn(),
  skills: [] as SkillEntry[],
}));

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, k) => String(params[k] ?? '')) : key,
  }),
}));
vi.mock('@/components/chat/ConfirmDialog', () => ({
  ConfirmDialog: ({
    open,
    title,
    description,
    confirmLabel,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    title: string;
    description?: string;
    confirmLabel: string;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div data-confirm-dialog="">
        <h2>{title}</h2>
        <p>{description}</p>
        <button
          type="button"
          data-confirm-accept=""
          onClick={() => {
            onConfirm();
            onOpenChange(false);
          }}
        >
          {confirmLabel}
        </button>
      </div>
    ) : null,
}));
vi.mock('@/lib/copyText', () => ({ copyText: harness.copyText }));
vi.mock('@/components/ui/toast', () => ({ addToast: harness.toast }));
vi.mock('@/components/ui/textarea', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/textarea')>();
  return {
    ...actual,
    Textarea: ({ onChange, onInput, ...props }: ComponentProps<typeof actual.Textarea>) => (
      <actual.Textarea
        {...props}
        onChange={onChange}
        onInput={(event) => {
          onInput?.(event);
          onChange?.({
            ...event,
            target: event.currentTarget,
          } as ChangeEvent<HTMLTextAreaElement>);
        }}
      />
    ),
  };
});
vi.mock('@/components/ui/checkbox', () => ({
  Checkbox: ({
    checked,
    onCheckedChange,
    onClick,
    ...props
  }: Omit<ComponentProps<'button'>, 'onClick'> & {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    onClick?: (event: MouseEvent) => void;
  }) => (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked === true}
      onClick={(event) => {
        onClick?.(event);
        onCheckedChange?.(checked !== true);
      }}
      {...props}
    />
  ),
}));
vi.mock('@/components/chat/Markdown', () => ({
  Markdown: ({ text }: { text: string }) => <span data-test-markdown="">{text}</span>,
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: Record<string, unknown>) => unknown) =>
    select({
      skills: harness.skills,
      disabledBuiltinSkills: [],
      toggleBuiltinSkill: harness.toggleBuiltinSkill,
      updateSkill: harness.updateSkill,
      setSkillsEnabled: harness.setSkillsEnabled,
      removeSkill: harness.removeSkill,
      loadLocalSkills: false,
      setLoadLocalSkills: vi.fn(),
      loadHarnessAssets: false,
      setLoadHarnessAssets: vi.fn(),
    }),
}));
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

async function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  await act(async () => {
    textarea.value = value;
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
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
  vi.stubGlobal('HTMLTextAreaElement', dom.window.HTMLTextAreaElement);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('Node', dom.window.Node);
  vi.stubGlobal('DocumentFragment', dom.window.DocumentFragment);
  vi.stubGlobal('Event', dom.window.Event);
  Object.assign(dom.window, {
    electronAPI: {
      assets: {
        readSkillDocument: harness.readSkillDocument,
        readSkillConfig: harness.readSkillConfig,
        writeSkillConfig: harness.writeSkillConfig,
        revealSkillFile: harness.revealSkillFile,
        skillOccupancy: harness.skillOccupancy,
      },
    },
  });
  Object.defineProperty(dom.window.HTMLTextAreaElement.prototype, 'defaultValue', {
    configurable: true,
    get(this: HTMLTextAreaElement) {
      return this.textContent ?? '';
    },
    set(this: HTMLTextAreaElement, value: string) {
      this.textContent = value;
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
  harness.readSkillConfig.mockResolvedValue({ ok: true, content: '' });
  harness.writeSkillConfig.mockResolvedValue({ ok: true, bytes: 0 });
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

describe('Skills Split Master-Detail 工作区', () => {
  it('保留关键 rowId 并在初始选中内置技能时自动加载文档且无嵌套卡片', async () => {
    expect(container.querySelector('[data-settings-row="skills.root"]')).not.toBeNull();
    expect(container.querySelector('[data-settings-row="skills.built-in"]')).not.toBeNull();
    expect(
      container.querySelector('[data-settings-row="skills.load-local-skills"]')
    ).not.toBeNull();
    expect(
      container.querySelector('[data-settings-row="skills.load-project-harness-assets"]')
    ).not.toBeNull();
    expect(container.textContent).toContain('Built-in read-only skill');
    expect(container.querySelector('[aria-label="Delete"]')).toBeNull();
    expect(container.querySelector('[data-enso="skill-preview"]')).not.toBeNull();
    expect(findNestedBoxes(container)).toEqual([]);
  });

  it('切换选中外部技能时展示引用路径、复制命令与全文、显示文件夹和删除入口', async () => {
    await click('[data-settings-row="skills.skill-1"]');
    expect(container.textContent).toContain('Referenced in place; original file stays untouched');
    expect(container.textContent).toContain('/home/u/.agents/skills/my-skill.v2/SKILL.md');
    expect(container.querySelector('[data-test-markdown]')?.textContent).toBe('# 正文\n');

    await click('[aria-label="Copy command"]');
    expect(harness.copyText).toHaveBeenCalledWith('/my-skill.v2');

    const copyBodyBtn = [...container.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('Copy full text')
    );
    expect(copyBodyBtn).not.toBeUndefined();
    await act(async () => {
      copyBodyBtn?.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    await settle();
    expect(harness.copyText).toHaveBeenCalledWith('# 正文\n');

    await click('[aria-label="Open Containing Folder"]');
    expect(harness.revealSkillFile).toHaveBeenCalledWith('skill-1', undefined);

    await click('[aria-label="Delete"]');
    expect(container.querySelector('[data-confirm-dialog]')?.textContent).toContain('my-skill.v2');
    await click('[data-confirm-accept]');
    expect(harness.removeSkill).toHaveBeenCalledWith('skill-1');
  });

  it('快速切换技能时丢弃过期 SKILL.md 响应，防止串台', async () => {
    let resolveSlow!: (value: { ok: true; filePath: string; body: string }) => void;
    harness.readSkillDocument.mockImplementation((id: string) => {
      if (id === 'builtin:enso-plugin') {
        return new Promise((resolve) => {
          resolveSlow = resolve;
        });
      }
      return Promise.resolve({
        ok: true,
        filePath: `/skills/${id}/SKILL.md`,
        body: `# doc:${id}`,
      });
    });

    await click('[data-settings-row="skills.builtin:enso-plugin"]');
    await click('[data-settings-row="skills.skill-1"]');
    expect(container.querySelector('[data-test-markdown]')?.textContent).toBe('# doc:skill-1');

    await act(async () => {
      resolveSlow({
        ok: true,
        filePath: '/skills/builtin:enso-plugin/SKILL.md',
        body: '# stale-plugin-doc',
      });
    });
    await settle();
    expect(container.querySelector('[data-test-markdown]')?.textContent).toBe('# doc:skill-1');
  });

  it('按作用域 pill 筛选列表并支持外部技能批量启用/禁用与清除选择', async () => {
    expect(container.querySelector('[aria-label="Select enso-config"]')).toBeNull();
    await click('[data-skill-scope="external"]');
    expect(container.querySelector('[data-settings-row="skills.builtin:enso-config"]')).toBeNull();
    expect(container.querySelector('[data-settings-row="skills.skill-1"]')).not.toBeNull();

    await click('[aria-label="Select my-skill.v2"]');

    const batchBar = container.querySelector('[data-skills-batch-bar]');
    expect(batchBar).not.toBeNull();
    expect(batchBar?.textContent).toContain('1 selected');

    const enableBtn = [...(batchBar?.querySelectorAll('button') ?? [])].find(
      (btn) => btn.textContent === 'Enable'
    );
    expect(enableBtn).not.toBeUndefined();
    await act(async () => {
      enableBtn?.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    await settle();
    expect(harness.setSkillsEnabled).toHaveBeenCalledWith(['skill-1'], true);

    const disableBtn = [...(batchBar?.querySelectorAll('button') ?? [])].find(
      (btn) => btn.textContent === 'Disable'
    );
    expect(disableBtn).not.toBeUndefined();
    await act(async () => {
      disableBtn?.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    await settle();
    expect(harness.setSkillsEnabled).toHaveBeenCalledWith(['skill-1'], false);

    const clearBtn = [...(batchBar?.querySelectorAll('button') ?? [])].find(
      (btn) => btn.textContent === 'Clear selection'
    );
    expect(clearBtn).not.toBeUndefined();
    await act(async () => {
      clearBtn?.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    await settle();
    expect(container.querySelector('[data-skills-batch-bar]')).toBeNull();
  });

  it('设置搜索命中 skills.built-in 时清掉藏住内置技能的作用域筛选', async () => {
    await click('[data-skill-scope="external"]');
    expect(container.querySelector('[data-settings-row="skills.built-in"]')).toBeNull();

    await act(async () => root.render(<SkillsSettings revealRowId="skills.built-in" />));
    await settle();
    expect(container.querySelector('[data-settings-row="skills.built-in"]')).not.toBeNull();
    expect(container.querySelector('[data-skill-scope="all"]')?.getAttribute('aria-pressed')).toBe(
      'true'
    );

    // 行 id 定位后仍保留，用户之后照样能再筛
    await click('[data-skill-scope="external"]');
    expect(container.querySelector('[data-settings-row="skills.built-in"]')).toBeNull();
  });

  it('其他行的搜索命中不改作用域筛选', async () => {
    await click('[data-skill-scope="external"]');
    await act(async () => root.render(<SkillsSettings revealRowId="skills.load-local-skills" />));
    await settle();
    expect(
      container.querySelector('[data-skill-scope="external"]')?.getAttribute('aria-pressed')
    ).toBe('true');
  });

  /** 详情面板标题（列表里的「内置」分组也有个屏幕阅读器用的 h2） */
  const inspectedSkill = () =>
    [...container.querySelectorAll('h2')]
      .map((h) => h.textContent?.trim())
      .find((text) => text !== 'Built-in');

  it('在「已启用」筛选下关掉当前技能，详情仍停在它上面', async () => {
    await click('[data-skill-scope="enabled"]');
    await click('[data-settings-row="skills.skill-1"]');
    expect(inspectedSkill()).toBe('my-skill.v2');

    harness.skills = [{ ...harness.skills[0], enabled: false }];
    await act(async () => root.render(<SkillsSettings />));
    await settle();

    expect(container.querySelector('[data-settings-row="skills.skill-1"]')).toBeNull();
    expect(inspectedSkill()).toBe('my-skill.v2');
  });
});

describe('Skills 按合集分组', () => {
  const skill = (id: string, path: string): SkillEntry => ({
    id,
    name: id,
    description: '演示用的技能',
    path,
    source: 'Claude Code',
    enabled: true,
  });

  it('合集里有两个技能时显示合集分组，平铺技能落进最后的「未分组」', async () => {
    harness.skills = [
      skill('flat', '/home/u/.claude/skills/code-review'),
      skill('mp-a', '/home/u/.claude/skills/mattpocock/tdd'),
      skill('mp-b', '/home/u/.claude/skills/mattpocock/grill-me'),
    ];
    await act(async () => root.render(<SkillsSettings />));
    await settle();

    const collections = container.querySelectorAll('[data-settings-row="skills.collection"]');
    expect(collections).toHaveLength(1);
    expect(collections[0]?.querySelector('h2')?.textContent).toBe('mattpocock');
    expect(
      [...collections[0].querySelectorAll('[data-settings-row^="skills.mp-"]')].map((row) =>
        row.getAttribute('data-settings-row')
      )
    ).toEqual(['skills.mp-a', 'skills.mp-b']);

    const ungrouped = container.querySelector('[data-settings-row="skills.ungrouped"]');
    expect(ungrouped?.querySelector('h2')?.textContent).toBe('Ungrouped');
    expect(ungrouped?.querySelector('[data-settings-row="skills.flat"]')).not.toBeNull();
    expect(container.textContent).toContain('mattpocock');
    expect(container.textContent).toContain('Ungrouped');

    const groups = container.querySelector('[data-skill-collections]');
    expect(
      [...(groups?.children ?? [])].map((section) => section.getAttribute('data-settings-row'))
    ).toEqual(['skills.collection', 'skills.ungrouped']);
    for (const id of ['flat', 'mp-a', 'mp-b']) {
      expect(container.querySelector(`[data-settings-row="skills.${id}"]`), id).not.toBeNull();
    }
    expect(findNestedBoxes(container)).toEqual([]);
  });

  it('只有平铺技能时和原来一样，没有分组标题', async () => {
    expect(container.querySelector('[data-settings-row="skills.skill-1"]')).not.toBeNull();
    expect(container.querySelector('[data-settings-row="skills.collection"]')).toBeNull();
    expect(container.querySelector('[data-settings-row="skills.ungrouped"]')).toBeNull();
    expect(container.querySelector('[data-skill-collections]')).toBeNull();
    expect(container.textContent).not.toContain('Ungrouped');
  });
});

describe('技能配置', () => {
  it('读取并保存技能配置', async () => {
    harness.readSkillConfig.mockResolvedValue({ ok: true, content: 'initial config' });
    await click('[data-settings-row="skills.skill-1"]');
    const input = container.querySelector<HTMLTextAreaElement>('[data-skill-config-input]');
    expect(input).not.toBeNull();
    expect(input!.value).toBe('initial config');

    await setTextareaValue(input!, 'updated config');
    const save = container.querySelector<HTMLButtonElement>('[data-skill-config-save]');
    expect(save).not.toBeNull();
    expect(save!.disabled).toBe(false);
    await act(async () => {
      save!.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    await settle();
    expect(harness.writeSkillConfig).toHaveBeenCalledWith('skill-1', 'updated config');
    expect(container.querySelector('[data-skill-config-status]')?.textContent).toBe('Saved');
  });

  it('超过上限时禁用保存并显示提示', async () => {
    await click('[data-settings-row="skills.skill-1"]');
    const input = container.querySelector<HTMLTextAreaElement>('[data-skill-config-input]')!;
    await setTextareaValue(input, 'x'.repeat(9000));
    const save = container.querySelector<HTMLButtonElement>('[data-skill-config-save]')!;
    expect(save.disabled).toBe(true);
    expect(container.querySelector('[data-enso="skill-config"]')?.textContent).toContain(
      'Configuration exceeds the 8192-byte limit'
    );
  });

  it('保存失败时显示错误', async () => {
    harness.writeSkillConfig.mockResolvedValue({ ok: false, error: 'write-failed' });
    await click('[data-settings-row="skills.skill-1"]');
    const input = container.querySelector<HTMLTextAreaElement>('[data-skill-config-input]')!;
    await setTextareaValue(input, 'x');
    const save = container.querySelector<HTMLButtonElement>('[data-skill-config-save]')!;
    await act(async () => {
      save.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    await settle();
    expect(container.querySelector('[data-skill-config-status]')?.textContent).toBe(
      'Failed to save'
    );
  });
});
