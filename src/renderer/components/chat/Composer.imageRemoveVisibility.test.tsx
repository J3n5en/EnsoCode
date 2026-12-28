import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { touchDeclarations } from '@/components/ui/touchCss.testUtils';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => {
  const state = { keybindings: {}, privacyMasking: { enabled: false } };
  const useSettingsStore = (selector: (value: unknown) => unknown) => selector(state);
  useSettingsStore.getState = () => state;
  return { useSettingsStore };
});

const emptyStorage = {
  get length() {
    return 0;
  },
  key: () => null,
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
};

let root: Root;
let Composer: typeof import('./Composer').Composer;
let composerDrafts: typeof import('@/lib/composerDrafts').composerDrafts;

beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.assign(dom.window, {
    electronAPI: {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    getSelection: () => null,
  });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('Node', dom.window.Node);
  vi.stubGlobal('localStorage', emptyStorage);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.resetModules();
  ({ Composer } = await import('./Composer'));
  ({ composerDrafts } = await import('@/lib/composerDrafts'));
  composerDrafts.delete('a');
  root = createRoot(document.getElementById('root') as unknown as HTMLElement);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe('Composer 图片缩略图删除按钮', () => {
  it('桌面默认隐藏，悬停或键盘聚焦显示；触屏无悬停时常显可点', async () => {
    composerDrafts.set('a', {
      segments: [],
      images: [{ data: 'aGk=', mimeType: 'image/png' }],
      slashes: [],
    });
    await act(async () => {
      root.render(
        <Composer
          focusKey="a"
          commands={[]}
          running={false}
          busy={false}
          autoFocus={false}
          onSend={() => true}
          onAbort={() => {}}
        />
      );
    });
    const image = document.querySelector('img');
    expect(image).toBeTruthy();
    expect(image?.closest('div.group')).toBeTruthy();
    const remove = image?.closest('div.group')?.querySelectorAll('button')[1];
    expect(remove).toBeTruthy();
    const className = (remove as Element).className;
    expect(className).toContain('opacity-0');
    expect(className).toContain('group-hover:opacity-100');
    expect(className).toContain('focus-visible:opacity-100');
    const touch = await touchDeclarations(className);
    expect(touch.opacity).toBe('100%');
  });
});
