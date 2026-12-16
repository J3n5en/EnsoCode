import { describe, expect, it } from 'vitest';
import { virtualSlots, virtualWindow } from './virtualWindow';

/** 行高 20，视口 100：正好 5 行一屏 */
const ROW = 20;
const SCREEN = 100;

const rowsOf = (count: number) => Array.from({ length: count }, () => ROW);

describe('virtualWindow', () => {
  it('keep 落在窗口外时单独交出这一行，占位加行高仍等于总高', () => {
    const heights = rowsOf(100);
    for (const [scrollTop, keep] of [
      [1000, 3],
      [0, 90],
      [1000, 52],
    ]) {
      const window = virtualWindow({
        count: 100,
        heights,
        estimate: ROW,
        scrollTop,
        viewport: SCREEN,
        keep,
      });
      const slots = virtualSlots(window);
      const rows = slots.flatMap((slot) => (slot.kind === 'row' ? [slot.index] : []));
      expect(rows).toContain(keep);
      // 行按顺序排，不重复
      expect(rows).toEqual([...new Set(rows)].sort((a, b) => a - b));
      const filled = slots.reduce(
        (sum, slot) => sum + (slot.kind === 'gap' ? slot.height : ROW),
        0
      );
      expect(filled).toBe(2000);
    }
  });

  it('空列表只交出零窗口', () => {
    expect(
      virtualWindow({ count: 0, heights: [], estimate: ROW, scrollTop: 0, viewport: SCREEN })
    ).toEqual({ start: 0, end: 0, offsetTop: 0, offsetBottom: 0, total: 0 });
  });

  it('一行比视口矮时整行都渲染，下面不占位', () => {
    expect(
      virtualWindow({ count: 1, heights: [ROW], estimate: ROW, scrollTop: 0, viewport: SCREEN })
    ).toEqual({ start: 0, end: 1, offsetTop: 0, offsetBottom: 0, total: 20 });
  });

  it('列表正好一屏：全部渲染，没有占位', () => {
    expect(
      virtualWindow({ count: 5, heights: rowsOf(5), estimate: ROW, scrollTop: 0, viewport: SCREEN })
    ).toEqual({ start: 0, end: 5, offsetTop: 0, offsetBottom: 0, total: 100 });
  });

  it('没有撑满一屏的末尾：末行之后的占位为零', () => {
    // 20 行共 400px，滚到 300 时最后 5 行正好填满视口
    expect(
      virtualWindow({
        count: 20,
        heights: rowsOf(20),
        estimate: ROW,
        scrollTop: 300,
        viewport: SCREEN,
      })
    ).toEqual({ start: 15, end: 20, offsetTop: 300, offsetBottom: 0, total: 400 });
  });

  it('滚到中段时只交出可视窗口，上下按行高占位', () => {
    // 100 行共 2000px，滚到 1000（第 50 行开始），视口 100 = 5 行
    expect(
      virtualWindow({
        count: 100,
        heights: rowsOf(100),
        estimate: ROW,
        scrollTop: 1000,
        viewport: SCREEN,
      })
    ).toEqual({ start: 50, end: 55, offsetTop: 1000, offsetBottom: 900, total: 2000 });
  });

  it('落在行中间时从这一行开始渲染，占位不减掉露出的小半行', () => {
    // 滚到 1010：第 50 行只露出下半截，它必须进 DOM 并从 offsetTop=1000 处开始
    const window = virtualWindow({
      count: 100,
      heights: rowsOf(100),
      estimate: ROW,
      scrollTop: 1010,
      viewport: SCREEN,
    });
    expect(window.start).toBe(50);
    expect(window.offsetTop).toBe(1000);
    expect(window.end).toBe(56);
  });

  it('上下各留 overscan 行，贴边时不越界', () => {
    expect(
      virtualWindow({
        count: 100,
        heights: rowsOf(100),
        estimate: ROW,
        scrollTop: 0,
        viewport: SCREEN,
        overscan: 3,
      })
    ).toEqual({ start: 0, end: 8, offsetTop: 0, offsetBottom: 1840, total: 2000 });

    expect(
      virtualWindow({
        count: 100,
        heights: rowsOf(100),
        estimate: ROW,
        scrollTop: 1940,
        viewport: SCREEN,
        overscan: 3,
      })
    ).toEqual({ start: 94, end: 100, offsetTop: 1880, offsetBottom: 0, total: 2000 });
  });

  it('展开行变高后，它后面的行整体下移，窗口跟着变', () => {
    // 第 5 行展开成 200px：它之前的行不受影响，之后的行下移 180
    const heights = rowsOf(100);
    heights[5] = 200;
    const collapsed = virtualWindow({
      count: 100,
      heights: rowsOf(100),
      estimate: ROW,
      scrollTop: 200,
      viewport: SCREEN,
    });
    const expanded = virtualWindow({
      count: 100,
      heights,
      estimate: ROW,
      scrollTop: 200,
      viewport: SCREEN,
    });
    expect(collapsed).toEqual({
      start: 10,
      end: 15,
      offsetTop: 200,
      offsetBottom: 1700,
      total: 2000,
    });
    // 滚到 200 时展开的那一行（top 100..300）正压在视口上
    expect(expanded.start).toBe(5);
    expect(expanded.offsetTop).toBe(100);
    expect(expanded.end).toBe(6);
    expect(expanded.total).toBe(2180);

    // 展开那一行整体滚过去之后，它后面的行按变高后的位置算：同一个 scrollTop
    // 在展开前是第 10 行，展开后是第 11 行（上面多出来 180px 把行往下推）
    const afterExpand = virtualWindow({
      count: 100,
      heights,
      estimate: ROW,
      scrollTop: 400,
      viewport: SCREEN,
    });
    expect(afterExpand.start).toBe(11);
    expect(afterExpand.end).toBe(16);
    expect(afterExpand.offsetTop).toBe(400);
    expect(afterExpand.offsetBottom).toBe(1680);
  });

  it('数据追加后窗口重算：停在上方时窗口不动，只多出下面的占位', () => {
    const before = virtualWindow({
      count: 20,
      heights: rowsOf(20),
      estimate: ROW,
      scrollTop: 0,
      viewport: SCREEN,
    });
    const after = virtualWindow({
      count: 40,
      heights: rowsOf(20),
      estimate: ROW,
      scrollTop: 0,
      viewport: SCREEN,
    });
    expect(before).toEqual({ start: 0, end: 5, offsetTop: 0, offsetBottom: 300, total: 400 });
    expect(after).toEqual({ start: 0, end: 5, offsetTop: 0, offsetBottom: 700, total: 800 });
  });

  it('追加数据不打断当前视角：滚到原末尾再追加，已渲染的行保持原位', () => {
    const before = virtualWindow({
      count: 20,
      heights: rowsOf(20),
      estimate: ROW,
      scrollTop: 240,
      viewport: SCREEN,
    });
    const after = virtualWindow({
      count: 40,
      heights: rowsOf(20),
      estimate: ROW,
      scrollTop: 240,
      viewport: SCREEN,
    });
    expect(before).toEqual({ start: 12, end: 17, offsetTop: 240, offsetBottom: 60, total: 400 });
    // 同一 scrollTop，渲染区间与上方占位一致，新的行只让下方占位变长
    expect(after.start).toBe(12);
    expect(after.offsetTop).toBe(240);
    expect(after.offsetBottom).toBe(460);
  });

  it('还没量到的行按估算值算，量到的用真实高度', () => {
    // 前 3 行量到 20，其余按估算 30；视口 100，滚到 60
    const window = virtualWindow({
      count: 10,
      heights: [20, 20, 20],
      estimate: 30,
      scrollTop: 60,
      viewport: SCREEN,
    });
    expect(window.total).toBe(270);
    expect(window.start).toBe(3);
    expect(window.offsetTop).toBe(60);
    // 从 60 到 160：第 3、4、5 行（30 高）落在里面，60+30*4=180 之后的第 6 行不进窗口
    expect(window.end).toBe(7);
  });

  it('行高完全算不出来时整段渲染，不留一片空白', () => {
    expect(
      virtualWindow({ count: 5, heights: [], estimate: 0, scrollTop: 0, viewport: SCREEN })
    ).toEqual({ start: 0, end: 5, offsetTop: 0, offsetBottom: 0, total: 0 });
  });

  it('视口高度未知时整段渲染，不做裁剪', () => {
    expect(
      virtualWindow({ count: 200, heights: [], estimate: ROW, scrollTop: 0, viewport: 0 })
    ).toEqual({ start: 0, end: 200, offsetTop: 0, offsetBottom: 0, total: 4000 });
  });

  it('滚过总高之后没有行可渲染，占位也不出现负数', () => {
    const window = virtualWindow({
      count: 10,
      heights: rowsOf(10),
      estimate: ROW,
      scrollTop: 9999,
      viewport: SCREEN,
    });
    expect(window.start).toBe(10);
    expect(window.end).toBe(10);
    expect(window.offsetTop).toBe(200);
    expect(window.offsetBottom).toBe(0);
  });
});
