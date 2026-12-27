import { maskExaApiKey } from '@shared/webSearchChain';
import { parseHTML } from 'linkedom';
import { act, type ChangeEvent, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExaApiKeyRow } from './BuiltinToolsSettings';

const harness = vi.hoisted(() => ({
  exaApiKey: '',
  setExaApiKey: vi.fn(),
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: unknown) => unknown) => select(harness),
}));
vi.mock('./kit', () => ({
  SettingsButton: ({
    children,
    ...props
  }: ComponentProps<'button'> & { variant?: string; size?: string }) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}));
vi.mock('@/components/ui/input', () => ({
  Input: ({ onChange, ...props }: ComponentProps<'input'>) => (
    <input
      {...props}
      onInput={(event) =>
        onChange?.({ ...event, target: event.currentTarget } as ChangeEvent<HTMLInputElement>)
      }
    />
  ),
}));

let root: Root;
let container: HTMLElement;

const render = async () => {
  await act(async () => root.render(<ExaApiKeyRow disabled={false} />));
};
const input = () => container.querySelector('#exa-api-key-input') as HTMLInputElement;
const button = (text: string) =>
  [...container.querySelectorAll('button')].find((element) => element.textContent === text);

beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
  harness.exaApiKey = '';
  harness.setExaApiKey.mockReset();
  harness.setExaApiKey.mockImplementation((key: string) => {
    harness.exaApiKey = key.trim();
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('ExaApiKeyRow', () => {
  it('未配置时显示占位和免 key 状态', async () => {
    await render();
    expect(input().placeholder).toBe(
      'Paste your exa.ai API key (leave empty to use keyless hosted search)'
    );
    expect(container.textContent).toContain('Keyless hosted search in use');
    expect(input().value).toBe('');
  });

  it('保存后输入变成掩码，不再显示完整 key', async () => {
    await render();
    const key = 'exa_secretkey_zz9';
    await act(async () => {
      input().value = key;
      input().dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => button('Save')?.click());
    expect(harness.setExaApiKey).toHaveBeenCalledWith(key);
    expect(input().value).toBe(maskExaApiKey(key));
    expect(input().value).not.toContain(key);
    expect(input().value).toContain('•');
  });

  it('已配置时输入框一开始就是掩码', async () => {
    const key = 'exa_secretkey_zz9';
    harness.exaApiKey = key;
    await render();
    expect(input().value).toBe(maskExaApiKey(key));
    expect(input().value).toContain('•');
    expect(input().value).not.toContain(key);
    expect(container.textContent).toContain('Using your key');
  });

  it('清除会把 key 写成空串', async () => {
    harness.exaApiKey = 'exa_secretkey_zz9';
    await render();
    await act(async () => button('Clear')?.click());
    expect(harness.setExaApiKey).toHaveBeenCalledWith('');
  });
});
