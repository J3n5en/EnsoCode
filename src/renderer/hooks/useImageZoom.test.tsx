import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { zoomTransform } from '@/lib/imageZoom';
import { useImageZoom } from './useImageZoom';

// 视口 400×800，图片按 360×240 装进去：1x 时上下都装得下，只有放大后才有平移空间
const VIEWPORT = { width: 400, height: 800 };
const CONTENT = { width: 360, height: 240 };

function Probe({ onTap }: { onTap?: () => void }) {
  const { viewportRef, imageRef, view } = useImageZoom(onTap);
  return (
    <div ref={viewportRef} data-testid="viewport" data-zoom={view.zoom}>
      <img ref={imageRef} alt="" style={{ transform: zoomTransform(view) }} />
    </div>
  );
}

type Finger = { x: number; y: number };

let root: Root;
let viewport: HTMLElement;
let image: HTMLElement;
let onTap: Mock<() => void>;

/** 只派发 hook 真正读到的字段：touches 是 [clientX, clientY] 的列表 */
async function fire(type: string, touches: Finger[]) {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'touches', {
    value: touches.map((t) => ({ clientX: t.x, clientY: t.y })),
  });
  await act(async () => {
    viewport.dispatchEvent(event);
  });
}

/** 手势结束后浏览器补发的 click */
async function click() {
  await act(async () => {
    viewport.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
}

const zoom = () => Number(viewport.dataset.zoom);

function offset(): { x: number; y: number } {
  const match = /translate3d\((-?[\d.]+)px, (-?[\d.]+)px/.exec(image.getAttribute('style') ?? '');
  return match ? { x: Number(match[1]), y: Number(match[2]) } : { x: Number.NaN, y: Number.NaN };
}

async function pinch(from: number, to: number) {
  const at = (gap: number): Finger[] => [
    { x: 200 - gap / 2, y: 400 },
    { x: 200 + gap / 2, y: 400 },
  ];
  await fire('touchstart', at(from));
  await fire('touchmove', at(to));
}

/** 一根手指从 (200,400) 拖到 (200+dx,400+dy) */
async function drag(dx: number, dy: number) {
  await fire('touchstart', [{ x: 200, y: 400 }]);
  await fire('touchmove', [{ x: 200 + dx, y: 400 + dy }]);
  await fire('touchend', []);
}

beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  onTap = vi.fn<() => void>();
  const container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
  await act(async () => root.render(<Probe onTap={onTap} />));
  viewport = container.querySelector('[data-testid="viewport"]') as unknown as HTMLElement;
  image = container.querySelector('img') as unknown as HTMLElement;
  // linkedom 没有布局：按上面的常量把真实几何喂进去
  viewport.getBoundingClientRect = () => ({ ...VIEWPORT, left: 0, top: 0 }) as DOMRect;
  for (const [name, value] of [
    ['clientWidth', VIEWPORT.width],
    ['clientHeight', VIEWPORT.height],
  ] as const) {
    Object.defineProperty(viewport, name, { value, configurable: true });
  }
  for (const [name, value] of [
    ['offsetWidth', CONTENT.width],
    ['offsetHeight', CONTENT.height],
  ] as const) {
    Object.defineProperty(image, name, { value, configurable: true });
  }
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('双指捏合', () => {
  it('两指拉开按指距比例放大：80px → 300px 是 3.75 倍', async () => {
    await pinch(80, 300);
    expect(zoom()).toBe(3.75);
  });

  it('松开手指保持当前倍率，不回弹', async () => {
    await pinch(80, 160);
    expect(zoom()).toBe(2);
    await fire('touchend', []);
    expect(zoom()).toBe(2);
  });

  it('捏不到 1x 以下，也张不到 5x 以上', async () => {
    await pinch(300, 20);
    expect(zoom()).toBe(1);
    await fire('touchend', []);
    await pinch(20, 2000);
    expect(zoom()).toBe(5);
  });
});

describe('单击关闭', () => {
  it('点一下当场就关，不等任何定时器', async () => {
    // 把关闭改成「等一会儿判双击」这条断言就会挂：spy 在推进定时器之前不会被调用
    vi.useFakeTimers();
    await fire('touchstart', [{ x: 200, y: 400 }]);
    await fire('touchend', []);
    await click();
    expect(onTap).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('拖动过再补发 click 不关闭', async () => {
    await drag(120, 60);
    await click();
    expect(onTap).not.toHaveBeenCalled();
  });

  it('双指捏合后补发 click 不关闭', async () => {
    await pinch(80, 240);
    await fire('touchend', []);
    await click();
    expect(onTap).not.toHaveBeenCalled();
  });
});

describe('放大后单指平移', () => {
  it('跟着手指走', async () => {
    await pinch(80, 240);
    await fire('touchend', []);
    await drag(-60, 0);
    expect(zoom()).toBe(3);
    expect(offset().x).toBe(-60);
  });

  it('拖到边界停住：3x 的图宽 1080、视口 400，最多平移 340', async () => {
    await pinch(80, 240);
    await fire('touchend', []);
    await drag(2000, 2000);
    expect(zoom()).toBe(3);
    // 高度 720 仍装得下 800，竖向不能动
    expect(offset()).toEqual({ x: 340, y: 0 });
  });

  it('1x 时拖不动，也不会因为拖动而关闭', async () => {
    await drag(120, 60);
    expect(offset()).toEqual({ x: 0, y: 0 });
    expect(onTap).not.toHaveBeenCalled();
  });
});
