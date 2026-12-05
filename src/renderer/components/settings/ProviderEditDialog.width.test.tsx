import type { ModelProvider } from '@shared/types';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderEditDialog } from './ProviderEditDialog';

/**
 * 「编辑服务商」弹窗的宽度契约。
 *
 * DialogContent 的默认宽度是 max-w-lg（512px，见 ui/dialog.tsx）。这个弹窗里每
 * 一行模型要放下开关、chevron、名称、覆盖徽标、「Image generation」和删除按钮，
 * 512px 扣掉左右 px-6 后名称只剩一百多像素，长模型 id 只能被截断。布局本身在
 * node 渲染测试里量不到，所以这里断言弹窗向 Dialog 申请的宽度：比默认更宽，且
 * 有上限，窄屏仍由 DialogPopup 自带的 w-full 收缩。
 */
const harness = vi.hoisted(() => ({
  contentClassName: [] as (string | undefined)[],
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/dialog', () => {
  const Wrap = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    Dialog: Wrap,
    DialogHeader: Wrap,
    DialogTitle: Wrap,
    DialogContent: ({
      className,
      children,
    }: {
      className?: string;
      children?: React.ReactNode;
    }) => {
      harness.contentClassName.push(className);
      return <div className={className}>{children}</div>;
    },
  };
});
vi.mock('@/stores/modelDirectory', () => ({
  useModelDirectoryStore: (selector: (state: unknown) => unknown) => selector({ snapshot: null }),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: Object.assign(
    (selector: (state: unknown) => unknown) => selector({ providers: [], updateProvider: vi.fn() }),
    { getState: () => ({ providers: [], defaultModel: null }) }
  ),
}));
vi.mock('./ProviderApiForm', () => ({
  ProviderApiForm: () => <div data-slot="provider-api-form" />,
}));

const provider: ModelProvider = {
  id: 'chat',
  name: 'Chat provider',
  api: 'openai-completions',
  apiKey: 'test-key',
  baseUrl: 'https://example.com/v1',
  enabled: true,
  models: [{ id: 'chat-model', enabled: true }],
};

beforeEach(() => {
  harness.contentClassName = [];
});

describe('编辑服务商弹窗宽度', () => {
  it('申请比默认 max-w-lg 更宽的上限，且不设固定宽度', () => {
    const html = renderToStaticMarkup(<ProviderEditDialog provider={provider} onClose={vi.fn()} />);
    expect(html).toContain('provider-api-form');
    const classes = (harness.contentClassName.at(-1) ?? '').split(/\s+/);
    expect(classes).toContain('max-w-[720px]');
    // 只设上限：窄屏由 DialogPopup 基类的 w-full 按视口收缩，固定宽度会顶破小窗口
    expect(classes.filter((name) => /^w-/.test(name))).toEqual([]);
  });
});
