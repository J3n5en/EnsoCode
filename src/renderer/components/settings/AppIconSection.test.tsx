import { parseHTML } from 'linkedom';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppIconSection } from './AppIconSection';

const harness = vi.hoisted(() => ({
  get: vi.fn(),
  setFromPath: vi.fn(),
  reset: vi.fn(),
  selectFile: vi.fn(),
  changed: [] as (() => void)[],
  toast: vi.fn(),
}));
vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params?.[name] ?? '')),
  }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: harness.toast }));
vi.mock('@/components/ui/button', () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<'button'> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  ),
}));

const PREVIEW = 'data:image/png;base64,iVBORw0KGgo=';
const DEFAULT = { custom: false, preview: null };
const CUSTOM = { custom: true, preview: PREVIEW };

let root: Root;
let container: HTMLElement;

const mount = async ({ remote = false, platform = 'darwin' } = {}) => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(dom.window, {
    electronAPI: {
      remote,
      env: { platform },
      dialog: { selectFile: harness.selectFile },
      appIcon: {
        get: harness.get,
        setFromPath: harness.setFromPath,
        reset: harness.reset,
        onChanged: (callback: () => void) => {
          harness.changed.push(callback);
          return () => {
            harness.changed = harness.changed.filter((cb) => cb !== callback);
          };
        },
      },
    },
  });
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
  await act(async () => root.render(<AppIconSection />));
};
const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent === label);
const previewImage = () => container.querySelector('img');
const placeholder = () => container.querySelector('[data-testid="app-icon-placeholder"]');

beforeEach(() => {
  vi.clearAllMocks();
  harness.changed = [];
  harness.get.mockResolvedValue(DEFAULT);
  harness.selectFile.mockResolvedValue('/Users/me/seal.png');
  harness.setFromPath.mockResolvedValue({ ok: true, state: CUSTOM });
  harness.reset.mockResolvedValue({ ok: true, state: DEFAULT });
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('AppIconSection', () => {
  it('shows the limits and a placeholder with reset disabled by default', async () => {
    await mount();
    expect(container.textContent).toContain('App icon');
    expect(container.textContent).toContain(
      'PNG or JPEG, at least 64 × 64 px, up to 10 MB. It is center-cropped to a rounded square.'
    );
    expect(placeholder()).not.toBeNull();
    expect(previewImage()).toBeNull();
    expect(button('Reset to default')?.disabled).toBe(true);
  });

  it('picks a PNG/JPEG file and sends its path to Main', async () => {
    await mount();
    await act(async () => button('Choose image…')?.click());
    expect(harness.selectFile).toHaveBeenCalledWith(['png', 'jpg', 'jpeg']);
    expect(harness.setFromPath).toHaveBeenCalledWith('/Users/me/seal.png');
    expect(previewImage()?.getAttribute('src')).toBe(PREVIEW);
    expect(button('Reset to default')?.disabled).toBe(false);
    expect(harness.toast).not.toHaveBeenCalled();
  });

  it('does nothing when the file dialog is cancelled', async () => {
    harness.selectFile.mockResolvedValueOnce(null);
    await mount();
    await act(async () => button('Choose image…')?.click());
    expect(harness.setFromPath).not.toHaveBeenCalled();
    expect(harness.toast).not.toHaveBeenCalled();
  });

  it('explains a rejected image and keeps the placeholder', async () => {
    harness.setFromPath.mockResolvedValueOnce({ ok: false, reason: 'too-small' });
    await mount();
    await act(async () => button('Choose image…')?.click());
    expect(harness.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        description: 'The image must be at least 64 × 64 pixels.',
      })
    );
    expect(placeholder()).not.toBeNull();
    expect(previewImage()).toBeNull();
  });

  it('shows the stored custom icon and resets it', async () => {
    harness.get.mockResolvedValue(CUSTOM);
    await mount();
    expect(previewImage()?.getAttribute('src')).toBe(PREVIEW);
    await act(async () => button('Reset to default')?.click());
    expect(harness.reset).toHaveBeenCalledTimes(1);
    expect(previewImage()).toBeNull();
    expect(placeholder()).not.toBeNull();
  });

  it('refreshes when another window changes the icon', async () => {
    await mount();
    harness.get.mockResolvedValue(CUSTOM);
    await act(async () => {
      for (const callback of harness.changed) callback();
    });
    expect(previewImage()?.getAttribute('src')).toBe(PREVIEW);
  });

  it('notes the Windows taskbar limitation only on Windows', async () => {
    await mount({ platform: 'win32' });
    expect(container.textContent).toContain('The installed Windows app keeps its taskbar icon.');
  });

  it('is hidden in remote clients', async () => {
    await mount({ remote: true });
    expect(container.textContent).not.toContain('App icon');
    expect(harness.get).not.toHaveBeenCalled();
  });
});
