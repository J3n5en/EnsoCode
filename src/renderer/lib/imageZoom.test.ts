import { describe, expect, it } from 'vitest';
import {
  clamp,
  clampPan,
  clampZoom,
  IDENTITY_VIEW,
  MAX_ZOOM,
  MIN_ZOOM,
  panBounds,
  pinchZoom,
  pointerDistance,
  type ZoomView,
  zoomAbout,
  zoomTransform,
} from './imageZoom';

/** 图片局部坐标 p（相对布局中心、未缩放）在屏幕上的位置 */
const onScreen = (view: ZoomView, p: { x: number; y: number }) => ({
  x: view.x + view.zoom * p.x,
  y: view.y + view.zoom * p.y,
});

describe('clamp', () => {
  it('夹在区间内，区间内原样返回', () => {
    expect(clamp(-3, 0, 10)).toBe(0);
    expect(clamp(42, 0, 10)).toBe(10);
    expect(clamp(7, 0, 10)).toBe(7);
  });

  it('倍率夹在 1x 到 5x', () => {
    expect(clampZoom(0.2)).toBe(MIN_ZOOM);
    expect(clampZoom(12)).toBe(MAX_ZOOM);
    expect(clampZoom(3.3)).toBe(3.3);
  });
});

describe('pointerDistance', () => {
  it('两指距离与方向、先后无关', () => {
    expect(pointerDistance({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(5);
    expect(pointerDistance({ x: 3, y: 4 }, { x: 0, y: 0 })).toBe(5);
    expect(pointerDistance({ x: -10, y: 5 }, { x: -10, y: 5 })).toBe(0);
  });
});

describe('pinchZoom', () => {
  it('指距不变就是原倍率', () => {
    expect(pinchZoom(1, 120, 120)).toBe(1);
    expect(pinchZoom(2.5, 80, 80)).toBe(2.5);
  });

  it('倍率按指距比例变化', () => {
    expect(pinchZoom(1, 100, 200)).toBe(2);
    expect(pinchZoom(2, 100, 150)).toBe(3);
    expect(pinchZoom(4, 200, 100)).toBe(2);
  });

  it('两端都夹住：捏不到 1x 以下，张不到 5x 以上', () => {
    expect(pinchZoom(1, 200, 50)).toBe(MIN_ZOOM);
    expect(pinchZoom(2, 100, 10_000)).toBe(MAX_ZOOM);
  });

  it('起始两指重合时不出 NaN/Infinity', () => {
    expect(pinchZoom(2, 0, 50)).toBe(2);
  });
});

describe('panBounds / clampPan', () => {
  const viewport = { width: 400, height: 800 };
  const content = { width: 360, height: 240 };

  it('1x 下装得下视口的图不能平移', () => {
    expect(panBounds(content, viewport, 1)).toEqual({ x: 0, y: 0 });
    const view = clampPan({ zoom: 1, x: 50, y: -70 }, panBounds(content, viewport, 1));
    expect(zoomTransform(view)).toBe('translate3d(0px, 0px, 0) scale(1)');
  });

  it('放大后每个方向能平移出界部分的一半，仍装得下的方向不能动', () => {
    // 2x：720×480，宽出界 320、高仍装得下
    expect(panBounds(content, viewport, 2)).toEqual({ x: 160, y: 0 });
    // 5x：1800×1200
    expect(panBounds(content, viewport, 5)).toEqual({ x: 700, y: 200 });
  });

  it('偏移夹在边界内，边界内原样保留', () => {
    const bounds = panBounds(content, viewport, 5);
    expect(clampPan({ zoom: 5, x: 9999, y: -9999 }, bounds)).toEqual({ zoom: 5, x: 700, y: -200 });
    expect(clampPan({ zoom: 5, x: -120, y: 30 }, bounds)).toEqual({ zoom: 5, x: -120, y: 30 });
  });

  it('夹住后图片仍盖住视口中心，拖不出视野', () => {
    const zoom = 3;
    const view = clampPan({ zoom, x: 1e6, y: -1e6 }, panBounds(content, viewport, zoom));
    const left = view.x - (content.width * zoom) / 2;
    const right = view.x + (content.width * zoom) / 2;
    expect(left).toBeLessThanOrEqual(-viewport.width / 2);
    expect(right).toBeGreaterThanOrEqual(viewport.width / 2);
  });
});

describe('zoomAbout', () => {
  it('缩放锚点在屏幕上不动', () => {
    const start: ZoomView = { zoom: 1.5, x: 30, y: -20 };
    const anchor = { x: 120, y: -60 };
    const local = { x: (anchor.x - start.x) / start.zoom, y: (anchor.y - start.y) / start.zoom };
    for (const zoom of [1, 2.5, 5]) {
      const next = zoomAbout(start, zoom, anchor);
      expect(next.zoom).toBe(zoom);
      const p = onScreen(next, local);
      expect(p.x).toBeCloseTo(anchor.x);
      expect(p.y).toBeCloseTo(anchor.y);
    }
  });

  it('以中心缩放不产生平移', () => {
    expect(zoomAbout(IDENTITY_VIEW, 2.5, { x: 0, y: 0 })).toEqual({ zoom: 2.5, x: 0, y: 0 });
  });

  it('倍率不变时视图不变', () => {
    const view: ZoomView = { zoom: 2, x: 40, y: 10 };
    expect(zoomAbout(view, 2, { x: -300, y: 77 })).toEqual(view);
  });
});

describe('zoomTransform', () => {
  it('写成 translate3d(xpx, ypx, 0) scale(zoom)', () => {
    expect(zoomTransform(IDENTITY_VIEW)).toBe('translate3d(0px, 0px, 0) scale(1)');
    expect(zoomTransform({ zoom: 2.5, x: -12.5, y: 40 })).toBe(
      'translate3d(-12.5px, 40px, 0) scale(2.5)'
    );
  });

  it('浮点残差不写成指数形式', () => {
    expect(zoomTransform({ zoom: 2, x: 1.4e-14, y: -3e-15 })).toBe(
      'translate3d(0px, 0px, 0) scale(2)'
    );
  });
});
