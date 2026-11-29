import type { CursorSdkActionResult, CursorSdkStatus } from '@shared/types/cursorSdk';
import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProviderApiForm } from './ProviderApiForm';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    locale: 'en',
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? key.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k] ?? '')) : key,
  }),
}));

describe('ProviderApiForm cursor-sdk mode', () => {
  let root: Root | undefined;

  function mount(cursorSdkApi: {
    status: () => Promise<CursorSdkStatus>;
    install: () => Promise<CursorSdkActionResult>;
    uninstall: () => Promise<CursorSdkActionResult>;
  }) {
    const dom = parseHTML('<html><body><div id="root"></div></body></html>');
    vi.stubGlobal(
      'window',
      Object.assign(dom.window, {
        electronAPI: {
          cursorSdk: cursorSdkApi,
          providers: {
            listModels: vi.fn(async () => ({
              ok: true,
              models: [{ id: 'composer-2.5' }],
            })),
            test: vi.fn(async () => ({ ok: true, latencyMs: 12, message: 'Connected' })),
          },
        },
      })
    );
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('Element', dom.window.Element);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = dom.document.getElementById('root');
    if (!container) throw new Error('Missing root');
    root = createRoot(container);
    return { dom, container };
  }

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = undefined;
    vi.unstubAllGlobals();
  });

  it('hides Base URL / API Type for Cursor, disables Fetch until SDK is installed, and enables it after clicking Install', async () => {
    let installed = false;
    const installFn = vi.fn(async (): Promise<CursorSdkActionResult> => {
      installed = true;
      return {
        ok: true,
        status: { supported: true, installed: true, version: '1.5.2' },
      };
    });

    const { container } = mount({
      status: vi.fn(async () => ({
        supported: true,
        installed,
        version: '1.5.2',
      })),
      install: installFn,
      uninstall: vi.fn(async () => ({
        ok: true,
        status: { supported: true, installed: false, version: '1.5.2' },
      })),
    });

    await act(async () => {
      root!.render(
        <ProviderApiForm
          catalogId="cursor"
          initialValue={{
            name: 'Cursor',
            api: 'cursor-sdk',
            apiKey: 'grok_key_1',
            baseUrl: 'https://api.cursor.com',
            models: [],
          }}
          oauth={false}
          onCancel={vi.fn()}
          onSave={vi.fn()}
        />
      );
    });

    expect(container.textContent).not.toContain('Base URL');
    expect(container.textContent).not.toContain('API Type');

    const installBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Install Cursor SDK')
    );
    const fetchBtnBefore = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Fetch models')
    );
    expect(installBtn).toBeDefined();
    expect(fetchBtnBefore?.hasAttribute('disabled')).toBe(true);

    await act(async () => {
      installBtn!.click();
    });

    expect(installFn).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Cursor SDK v1.5.2 installed');
    const fetchBtnAfter = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Fetch models')
    );
    expect(fetchBtnAfter?.hasAttribute('disabled')).toBe(false);
  });
});
