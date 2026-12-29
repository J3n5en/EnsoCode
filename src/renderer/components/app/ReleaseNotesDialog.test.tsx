import type { UpdateStatus } from '@shared/types/updater';
import beta323Html from '@shared/updater/__fixtures__/beta.323.atom.html?raw';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, createElement, type ReactNode, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReleaseNotesDialog } from './ReleaseNotesDialog';
import { useRestartOverlayStore } from './restartOverlayStore';
import { UpdateBanner } from './UpdateBanner';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, vars?: Record<string, string>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => vars?.[name] ?? ''),
  }),
}));
vi.mock('@/components/chat/Markdown', () => ({ markdownComponents: {} }));
const addToast = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/toast', () => ({ addToast }));
vi.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    size: _size,
    variant: _variant,
    ...props
  }: ComponentProps<'button'> & { size?: string; variant?: string }) =>
    createElement('button', { type: 'button', ...props }, children),
}));
vi.mock('@/components/ui/dialog', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const Close = createContext<() => void>(() => {});
  const Wrap = ({ children }: { children?: ReactNode }) => h('div', null, children);
  return {
    Dialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean;
      onOpenChange: (open: boolean) => void;
      children?: ReactNode;
    }) =>
      open
        ? h(
            Close.Provider,
            { value: () => onOpenChange(false) },
            h('div', { role: 'dialog' }, children)
          )
        : null,
    DialogClose: ({ children }: { children?: ReactNode }) =>
      h('button', { type: 'button', onClick: useContext(Close) }, children),
    DialogDescription: Wrap,
    DialogFooter: Wrap,
    DialogHeader: Wrap,
    DialogPanel: Wrap,
    DialogPopup: Wrap,
    DialogTitle: Wrap,
  };
});
vi.mock('@/components/ui/alert-dialog', async () => {
  const { createElement: h } = await import('react');
  const Wrap = ({ children }: { children?: ReactNode }) => h('div', null, children);
  return {
    AlertDialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? h('div', { role: 'alertdialog' }, children) : null,
    AlertDialogClose: ({ children }: { children?: ReactNode }) =>
      h('button', { type: 'button' }, children),
    AlertDialogDescription: Wrap,
    AlertDialogFooter: Wrap,
    AlertDialogHeader: Wrap,
    AlertDialogPopup: Wrap,
    AlertDialogTitle: Wrap,
  };
});

let root: Root;
let container: HTMLElement;
const downloadUpdate = vi.fn();
const quitAndInstall = vi.fn();
const checkForUpdates = vi.fn();
const dialog = () => container.querySelector('[role="dialog"]');
const githubLink = () =>
  [...(dialog()?.querySelectorAll('a') ?? [])].find(
    (a) => a.textContent === 'View full release notes on GitHub'
  );
const buttonOf = (text: string) =>
  [...(dialog()?.querySelectorAll('button') ?? [])].find((b) => b.textContent === text) as
    | HTMLButtonElement
    | undefined;

let push: (status: UpdateStatus) => void = () => {};

/** 与 Main 一致：downloading / error 状态不带 info */
const downloading = (percent: number): UpdateStatus => ({
  status: 'downloading',
  progress: { percent, bytesPerSecond: 0, total: 0, transferred: 0 },
});

function Host({ initial }: { initial: UpdateStatus }) {
  const [open, setOpen] = useState(true);
  const [status, setStatus] = useState(initial);
  push = setStatus;
  downloadUpdate.mockImplementation(async () => setStatus(downloading(0)));
  return createElement(ReleaseNotesDialog, { open, onOpenChange: setOpen, status });
}

async function render(
  element: ReturnType<typeof createElement>,
  api: Record<string, unknown> = {},
  initialStatus: UpdateStatus | null = null
): Promise<void> {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', window.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(window, {
    // 横幅高度动画在 linkedom 里跑不完：按 prefers-reduced-motion 走瞬时路径
    matchMedia: (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    electronAPI: {
      ...api,
      updater: {
        downloadUpdate,
        quitAndInstall,
        checkForUpdates,
        getState: async () => ({ host: 'desktop', status: initialStatus }),
        onStatus: (listener: (status: UpdateStatus) => void) => {
          push = listener;
          return () => {};
        },
      },
    },
  });
  container = window.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
  await act(async () => root.render(element));
}

const mount = (status: UpdateStatus) => render(createElement(Host, { initial: status }));

const available = {
  status: 'available',
  info: { version: '9.9.9', releaseNotes: 'Release notes body' },
} as UpdateStatus;

afterEach(async () => {
  await act(async () => root?.unmount());
  vi.unstubAllGlobals();
  downloadUpdate.mockReset();
  quitAndInstall.mockReset();
  checkForUpdates.mockReset();
  addToast.mockReset();
});

describe('ReleaseNotesDialog', () => {
  it('点「下载更新」开始下载，对话框保持打开、日志仍可读，下载按钮消失', async () => {
    await mount(available);
    await act(async () => buttonOf('Download update')?.click());
    expect(downloadUpdate).toHaveBeenCalledTimes(1);
    expect(dialog()).not.toBeNull();
    expect(dialog()?.textContent).toContain('Release notes body');
    expect(buttonOf('Download update')).toBeUndefined();
  });

  it('关闭按钮仍能关掉对话框', async () => {
    await mount(available);
    await act(async () => buttonOf('Download update')?.click());
    expect(dialog()).not.toBeNull();
    await act(async () => buttonOf('Later')?.click());
    expect(dialog()).toBeNull();
  });

  it('下载中与下载失败的状态不带 info 时仍显示原日志，并在对话框里给出进度与错误', async () => {
    await mount(available);
    await act(async () => buttonOf('Download update')?.click());
    await act(async () => push(downloading(42.4)));
    expect(dialog()?.textContent).toContain("What's new in 9.9.9");
    expect(dialog()?.textContent).toContain('Release notes body');
    expect(dialog()?.textContent).toContain('Downloading update… 42%');
    await act(async () => push({ status: 'error', error: 'net::ERR_INTERNET_DISCONNECTED' }));
    expect(dialog()?.textContent).toContain('Release notes body');
    expect(dialog()?.textContent).toContain('Update failed: net::ERR_INTERNET_DISCONNECTED');
  });

  it('下载中携带同版本精简 info 时保留原日志，换成更高版本时切换新日志并提示重新下载', async () => {
    await mount(available);
    await act(async () =>
      push({
        ...downloading(25),
        info: { version: '9.9.9' },
      })
    );
    expect(dialog()?.textContent).toContain("What's new in 9.9.9");
    expect(dialog()?.textContent).toContain('Release notes body');
    expect(dialog()?.textContent).toContain('Downloading update… 25%');

    await act(async () =>
      push({
        ...downloading(60),
        info: { version: '9.9.10', releaseNotes: 'Newer release notes' },
        supersededFrom: '9.9.9',
      })
    );
    expect(dialog()?.textContent).toContain("What's new in 9.9.10");
    expect(dialog()?.textContent).toContain('Newer release notes');
    expect(dialog()?.textContent).toContain(
      'Found newer version 9.9.10, downloading it instead… 60%'
    );
  });

  it('下载完成后点「重启以更新」先关掉对话框再重启，不和重启等待蒙版叠在一起', async () => {
    await mount(available);
    await act(async () => push({ ...available, status: 'downloaded' } as UpdateStatus));
    await act(async () => buttonOf('Restart to update')?.click());
    expect(quitAndInstall).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  });

  it('重启没被受理时给出提示，不再静默', async () => {
    quitAndInstall.mockResolvedValue({ ok: false, reason: 'error', error: 'boom' });
    await mount({ ...available, status: 'downloaded' } as UpdateStatus);
    await act(async () => buttonOf('Restart to update')?.click());
    expect(addToast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        title:
          'Restart to update failed: boom. Try Restart to update again in a moment; if it still fails, quit EnsoCode completely and reopen it.',
      })
    );
  });

  const groupedBody = `内测版本（预发布）0.3.16-beta.12，由 main 上的 55e619c 自动构建，只推送给内测渠道用户。

## 新功能 (2)

- 条目（#1115）
- 条目（#1116）

## 修复 (1)

- 条目（#1117）

iOS：\`xxx.ipa\` 是**未签名**的 ipa（文件名里 ios- 之后是 iOS 版本号与构建号），不能直接安装，需自行重签（AltStore、Sideloadly 或自有证书）。`;
  const releaseUrl = 'https://github.com/J3n5en/EnsoCode/releases/tag/v0.3.16-beta.12';

  it('分组正文渲染组名、条目和数量，并给出 GitHub 说明链接', async () => {
    await mount({
      status: 'available',
      info: { version: '0.3.16-beta.12', releaseNotes: groupedBody, releaseUrl },
    });
    const text = dialog()?.textContent ?? '';
    expect(text).toContain('内测版本（预发布）');
    expect(text).toMatch(/新功能\s*2/);
    expect(text).toMatch(/修复\s*1/);
    expect(text).toContain('条目');
    expect(dialog()?.querySelector('a[href$="/pull/1115"]')?.textContent).toBe('#1115');
    expect(dialog()?.querySelector('a[href$="/pull/1116"]')?.textContent).toBe('#1116');
    expect(dialog()?.querySelector('a[href$="/pull/1117"]')?.textContent).toBe('#1117');
    expect(text).toContain('未签名');
    const link = githubLink();
    expect(link?.getAttribute('href')).toBe(releaseUrl);
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noreferrer');
  });

  it('真实 beta.323 Atom HTML：分组容器带数量徽标、条目带领域标签、PR 号弱化为句末灰色链接、样板收进折叠的构建信息', async () => {
    await mount({
      status: 'available',
      info: {
        version: '0.3.16-beta.323',
        releaseNotes: beta323Html,
        releaseUrl: 'https://github.com/J3n5en/EnsoCode/releases/tag/v0.3.16-beta.323',
      },
    });
    const root = dialog() as HTMLElement;
    // 不再回退成整段 markdown 渲染：没有默认 h2
    expect(root.querySelector('h2')).toBeNull();

    const section = root.querySelector('section');
    expect(section).not.toBeNull();
    expect(section?.querySelector('h3')?.textContent).toBe('新功能');
    expect(section?.textContent).toContain('Git');
    expect(section?.textContent).toContain(
      'Git 历史：滚动到列表底部自动加载更多提交，并统一加载与空状态的显示'
    );
    // 数量徽标就是该组实际条目数
    const badge = [...(section?.querySelectorAll('span') ?? [])].find(
      (el) => el.textContent === '1'
    );
    expect(badge).toBeDefined();
    expect(badge?.className).toContain('rounded-full');

    // 主内容里不再出现样板文字和原文 PR 括号
    expect(section?.textContent).not.toContain('（#1149）');
    expect(section?.textContent).not.toContain('内测版本（预发布）');
    expect(section?.textContent).not.toContain('未签名');

    // 领域标签 + 图标
    const domainTag = [...(section?.querySelectorAll('span') ?? [])].find(
      (el) => el.textContent === 'Git'
    );
    expect(domainTag).toBeDefined();
    expect(domainTag?.querySelector('svg')).not.toBeNull();

    // PR 号是句末灰色小字链接，不是粉色内联
    const prLink = [...(section?.querySelectorAll('a') ?? [])].find(
      (a) => a.textContent === '#1149'
    );
    expect(prLink?.getAttribute('href')).toBe('https://github.com/J3n5en/EnsoCode/pull/1149');
    expect(prLink?.className).toContain('text-muted-foreground');
    expect(prLink?.className).toContain('text-xs');
    expect(prLink?.className).not.toContain('primary');

    // 样板收进默认收起的「构建信息」折叠区
    const details = root.querySelector('details');
    expect(details).not.toBeNull();
    expect(details?.hasAttribute('open')).toBe(false);
    expect(details?.querySelector('summary')?.textContent).toBe('Build info');
    expect(details?.textContent).toContain('内测版本（预发布）0.3.16-beta.323');
    expect(details?.textContent).toContain('未签名');

    // GitHub 说明链接仍在
    expect(githubLink()?.getAttribute('href')).toBe(
      'https://github.com/J3n5en/EnsoCode/releases/tag/v0.3.16-beta.323'
    );
  });

  it('旧格式正文仍整段渲染，没有 GitHub 说明链接', async () => {
    await mount({
      status: 'available',
      info: {
        version: '0.3.15',
        releaseNotes: '## 自 v0.3.15 以来的提交\n\n- fix: keep the header draggable\n',
      },
    });
    const text = dialog()?.textContent ?? '';
    expect(text).toContain('fix: keep the header draggable');
    expect(text).toContain('自 v0.3.15 以来的提交');
    expect(text).not.toContain('View full release notes on GitHub');
    expect(dialog()?.querySelector('a')).toBeNull();
  });

  it('CRLF 分组正文也按组渲染', async () => {
    await mount({
      status: 'available',
      info: {
        version: '0.3.16-beta.12',
        releaseNotes: groupedBody.replaceAll('\n', '\r\n'),
        releaseUrl,
      },
    });
    const text = dialog()?.textContent ?? '';
    expect(text).toMatch(/新功能\s*2/);
    expect(text).toMatch(/修复\s*1/);
    expect(dialog()?.querySelector('a[href$="/pull/1117"]')?.textContent).toBe('#1117');
    expect(githubLink()?.getAttribute('href')).toBe(releaseUrl);
  });
});

describe('UpdateBanner', () => {
  it('开始下载后横幅仍保留「更新日志」按钮，下载中可随时打开查看并手动关闭', async () => {
    const bannerNotesButton = () =>
      [...container.querySelectorAll('button')].find((b) => b.textContent === 'Release notes');
    const bannerCloseButton = () =>
      container.querySelector('button[title="Close"]') as HTMLButtonElement | null;

    await render(createElement(UpdateBanner));
    await act(async () => push(available));
    expect(bannerNotesButton()).toBeDefined();

    await act(async () => push(downloading(4)));
    expect(container.textContent).toContain('Downloading update… 4%');
    expect(bannerNotesButton()).toBeDefined();

    await act(async () => bannerNotesButton()?.click());
    expect(dialog()?.textContent).toContain("What's new in 9.9.9");
    expect(dialog()?.textContent).toContain('Release notes body');
    expect(dialog()?.textContent).toContain('Downloading update… 4%');

    await act(async () => push(downloading(52)));
    expect(dialog()?.textContent).toContain('Release notes body');
    expect(dialog()?.textContent).toContain('Downloading update… 52%');

    await act(async () => buttonOf('Later')?.click());
    expect(dialog()).toBeNull();

    await act(async () => bannerCloseButton()?.click());
    expect(bannerNotesButton()).toBeUndefined();
    await act(async () => push(downloading(70)));
    expect(bannerNotesButton()).toBeUndefined();

    await act(async () => push({ ...available, status: 'downloaded' } as UpdateStatus));
    expect(bannerNotesButton()).toBeDefined();
    expect(container.textContent).toContain('Restart to update');
  });

  it('下载中途挂载横幅时从 getState 同步状态并保留「更新日志」按钮', async () => {
    const initial: UpdateStatus = {
      ...downloading(18),
      info: available.info,
    };
    await render(createElement(UpdateBanner), {}, initial);
    const notes = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Release notes'
    );
    expect(container.textContent).toContain('Downloading update… 18%');
    expect(notes).toBeDefined();
    await act(async () => notes?.click());
    expect(dialog()?.textContent).toContain('Release notes body');
  });

  it('下载失败时更新日志对话框不随横幅消失，关掉后也不会在下次发现新版时自己弹出', async () => {
    await render(createElement(UpdateBanner));
    await act(async () => push(available));
    const notes = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Release notes'
    );
    await act(async () => notes?.click());
    await act(async () => buttonOf('Download update')?.click());
    await act(async () => push(downloading(10)));
    await act(async () => push({ status: 'error', error: 'boom' }));
    expect(dialog()?.textContent).toContain('Release notes body');
    expect(dialog()?.textContent).toContain('Update failed: boom');
    await act(async () => buttonOf('Later')?.click());
    expect(dialog()).toBeNull();
    await act(async () => push(available));
    expect(dialog()).toBeNull();
  });

  it('下载反复失败、自动重试已停：横幅说明是网络问题，并给「重试」；普通失败不显示横幅', async () => {
    const network =
      'Network connection is unstable: the update download kept failing, so automatic retries are paused. Check your network and click Retry.';
    const retryButton = () =>
      [...container.querySelectorAll('button')].find((b) => b.textContent === 'Retry');
    await render(createElement(UpdateBanner));
    await act(async () => push({ status: 'error', error: 'boom' }));
    expect(container.textContent).not.toContain(network);
    expect(retryButton()).toBeUndefined();

    await act(async () => push({ status: 'error', error: 'boom', downloadRetryExhausted: true }));
    expect(container.textContent).toContain(network);
    await act(async () => retryButton()?.click());
    expect(checkForUpdates).toHaveBeenCalledOnce();
  });

  it('已经在等命令结束后安装：横幅让位给等待条，等待结束（或换成别的等待）再回来', async () => {
    const restartLabel = () =>
      [...container.querySelectorAll('button')].find((b) => b.textContent === 'Restart to update');
    await render(createElement(UpdateBanner));
    await act(async () => push({ ...available, status: 'downloaded' } as UpdateStatus));
    expect(restartLabel()).toBeDefined();
    await act(async () =>
      useRestartOverlayStore.setState({
        state: { phase: 'waiting', reason: 'tool', exit: 'update' },
      })
    );
    expect(restartLabel()).toBeUndefined();
    await act(async () =>
      useRestartOverlayStore.setState({
        state: { phase: 'waiting', reason: 'tool', exit: 'quit' },
      })
    );
    expect(restartLabel()).toBeDefined();
    await act(async () => useRestartOverlayStore.setState({ state: null }));
    expect(restartLabel()).toBeDefined();
  });

  it('远程连桌面宿主：横幅上的重启更新先确认，确认后才安装', async () => {
    const restartIn = (scope: ParentNode | null) =>
      [...(scope?.querySelectorAll('button') ?? [])].find(
        (b) => b.textContent === 'Restart to update'
      );
    const confirm = () => container.querySelector('[role="alertdialog"]');
    await render(createElement(UpdateBanner), { remote: {} });
    await act(async () => push({ ...available, status: 'downloaded' } as UpdateStatus));
    await act(async () => restartIn(container)?.click());
    expect(quitAndInstall).not.toHaveBeenCalled();
    expect(confirm()?.textContent).toContain(
      'EnsoCode on the host computer will restart. Running sessions may be interrupted, and the connection will drop briefly.'
    );
    await act(async () => restartIn(confirm())?.click());
    expect(quitAndInstall).toHaveBeenCalledTimes(1);
  });
});
