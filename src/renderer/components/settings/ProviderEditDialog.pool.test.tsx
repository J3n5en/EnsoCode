import type { ModelProvider } from '@shared/types';
import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderInlineEditor } from './ProviderEditDialog';

/**
 * 顺序池在模型中心里是内联编辑器，dirty 会挂上设置离开守卫。
 * 只打开、不改任何东西时不能报未保存，否则切左栏、切分类、关设置都会被拦。
 */
const harness = vi.hoisted(() => ({ providers: [] as ModelProvider[] }));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/modelDirectory', () => ({
  useModelDirectoryStore: (selector: (state: unknown) => unknown) => selector({ snapshot: null }),
}));
vi.mock('@/stores/settings', () => {
  const getState = () => ({ providers: harness.providers, updateProvider: vi.fn() });
  return {
    useSettingsStore: Object.assign(
      (selector: (state: ReturnType<typeof getState>) => unknown) => selector(getState()),
      { getState }
    ),
  };
});
vi.mock('@/stores/oauthCredentials', () => ({
  useOauthCredentialStore: (selector: (state: unknown) => unknown) =>
    selector({
      snapshot: {
        revision: 1,
        availability: { status: 'ready', authenticatedAccountKeys: new Set<string>() },
      },
    }),
}));
vi.mock('@/components/ui/checkbox', () => ({
  Checkbox: ({
    checked,
    onCheckedChange,
  }: {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }) => (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked === true}
      onClick={() => onCheckedChange?.(!checked)}
    />
  ),
}));

const account = (id: string, key: string): ModelProvider => ({
  id,
  name: `ChatGPT (${id})`,
  api: 'openai-completions',
  apiKey: '',
  baseUrl: '',
  enabled: true,
  oauthAccountKey: key,
  models: [],
});

const pool: ModelProvider = {
  ...account('pool', 'openai-codex'),
  name: 'ChatGPT (automatic failover)',
  oauthAccountPool: { accountKeys: ['openai-codex', 'openai-codex#2'] },
};

let root: Root;
let dirtyReports: boolean[];

async function mountPool() {
  await act(async () => {
    root.render(
      <ProviderInlineEditor
        provider={pool}
        activeTab="config"
        onDirtyChange={(providerId, dirty) => {
          if (providerId === pool.id) dirtyReports.push(dirty);
        }}
      />
    );
  });
}

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.assign(dom.window, {
    electronAPI: { providers: { listOauth: vi.fn(async () => []) } },
  });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('Node', dom.window.Node);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  dirtyReports = [];
  root = createRoot(dom.document.getElementById('root') as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('顺序池内联编辑器的未保存状态', () => {
  it('成员账号的服务商被删后，只打开池不算未保存', async () => {
    // 第一个成员的服务商已删除：它在列表里排到最后，但池本身没被改动
    harness.providers = [pool, account('codex-2', 'openai-codex#2')];
    await mountPool();
    expect(dirtyReports).not.toContain(true);
  });

  it('真正勾掉一个成员时报未保存', async () => {
    harness.providers = [
      pool,
      account('codex-1', 'openai-codex'),
      account('codex-2', 'openai-codex#2'),
    ];
    await mountPool();
    expect(dirtyReports).not.toContain(true);
    const boxes = [...document.querySelectorAll('[role="checkbox"]')] as HTMLElement[];
    expect(boxes).toHaveLength(2);
    await act(async () => boxes[1].click());
    expect(dirtyReports.at(-1)).toBe(true);
  });
});
