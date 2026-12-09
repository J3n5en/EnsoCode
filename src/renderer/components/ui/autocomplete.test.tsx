import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Autocomplete, AutocompleteInput } from './autocomplete';

interface RecentProject {
  path: string;
  displayPath: string;
  sourceName: string;
}

let root: Root;
let container: HTMLElement;

function renderInput(next: string) {
  return root.render(
    <Autocomplete<RecentProject>
      value={next}
      onValueChange={(nextValue) => renderInput(nextValue ?? '')}
      items={[]}
      itemToStringValue={(item) => item.path}
    >
      <AutocompleteInput
        placeholder="Type a path or select from recent projects..."
        showClear={next.length > 0}
        showTrigger
      />
    </Autocomplete>
  );
}

/** 清空动画要用的 Web Animations API：linkedom 没有，退回成可取消的空动画 */
let animatedPrototype: object | null = null;
function stubAnimate() {
  const animate = vi.fn(() => ({ cancel: vi.fn(), finished: Promise.resolve() }));
  animatedPrototype = Element.prototype;
  (animatedPrototype as unknown as { animate: typeof animate }).animate = animate;
  return animate;
}

beforeEach(async () => {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', window.document);
  // base-ui / floating-ui 直接读全局构造器判断节点类型
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(window, {
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
    cancelAnimationFrame: (handle: number) => clearTimeout(handle),
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    // 清空动画要读 motion token，linkedom 没有计算样式
    getComputedStyle: () => ({
      getPropertyValue: () => '',
      matches: false,
    }),
  });
  container = window.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
  await act(async () => renderInput(''));
});

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  if (animatedPrototype) delete (animatedPrototype as { animate?: unknown }).animate;
  animatedPrototype = null;
  vi.unstubAllGlobals();
});

const wrap = () => container.querySelector('.t-clear') as HTMLElement;
const input = () => container.querySelector('input') as HTMLInputElement;
const mirror = () => container.querySelector('.t-clear-mirror') as HTMLElement;

describe('AutocompleteInput 的文本层', () => {
  it('有值时只由输入框绘制一次，镜像层不再复制这段文字', async () => {
    await act(async () => renderInput('D:\\work\\enso code'));

    expect(input().value).toBe('D:\\work\\enso code');
    expect(mirror().textContent).toBe('');
    expect(wrap().classList.contains('has-value')).toBe(false);
  });

  it('清空动画期间镜像层代显示要飞走的文字，输入框自己已经空了', async () => {
    const animate = stubAnimate();
    await act(async () => renderInput('D:\\work\\old'));

    const clear = container.querySelector('[data-slot="autocomplete-clear"]') as HTMLElement;
    await act(async () => clear.click());

    expect(animate).toHaveBeenCalled();
    expect(input().value).toBe('');
    expect(mirror().textContent).toBe('D:\\work\\old');
  });
});
