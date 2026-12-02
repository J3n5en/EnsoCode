import { describe, expect, it } from 'vitest';
import { groupPlacement, liftsIntoTitleRow } from './sidePanelTitleRow';

describe('groupPlacement：分组 tab 条是否在顶栏行（只有它能声明窗口拖拽区）', () => {
  // 只有 top/right 参与判断，bottom/left 留着让用例读得出几何
  const rect = (top: number, right: number, bottom: number, left: number) => ({
    top,
    right,
    bottom,
    left,
  });
  const dock = rect(0, 600, 800, 0);

  it('单分组：占满 dock，在顶栏行且在右上角', () => {
    expect(groupPlacement(dock, dock)).toEqual({ top: true, topRight: true });
  });

  it('上下两组：只有上面那组在顶栏行，下面那组的 tab 条在面板中段', () => {
    expect(groupPlacement(dock, rect(0, 600, 400, 0))).toEqual({
      top: true,
      topRight: true,
    });
    expect(groupPlacement(dock, rect(400, 600, 800, 0))).toEqual({
      top: false,
      topRight: false,
    });
  });

  it('左右两组：两组 tab 条都和顶栏同一行，只有右边那组在右上角', () => {
    expect(groupPlacement(dock, rect(0, 300, 800, 0))).toEqual({
      top: true,
      topRight: false,
    });
    expect(groupPlacement(dock, rect(0, 600, 800, 300))).toEqual({
      top: true,
      topRight: true,
    });
  });

  it('dock 不在视口原点（顶栏态 -44px 抬升、缩放带来的小数像素）也按相对位置判断', () => {
    const lifted = rect(-0.4, 1399.6, 855.6, 799.6);
    expect(groupPlacement(lifted, rect(0.2, 1399.8, 400, 799.6))).toEqual({
      top: true,
      topRight: true,
    });
    expect(groupPlacement(lifted, rect(1.5, 1399.6, 855.6, 799.6))).toEqual({
      top: false,
      topRight: false,
    });
  });
});

describe('liftsIntoTitleRow', () => {
  it('桌面外壳顶栏态且非窄屏时升进顶栏行', () => {
    expect(liftsIntoTitleRow({ titleRow: true, isMobile: false, settingsOpen: false })).toBe(true);
  });

  it('非顶栏外壳不升', () => {
    expect(liftsIntoTitleRow({ titleRow: false, isMobile: false, settingsOpen: false })).toBe(
      false
    );
  });

  it('窄屏不升', () => {
    expect(liftsIntoTitleRow({ titleRow: true, isMobile: true, settingsOpen: false })).toBe(false);
  });

  it('设置打开时回落进工作区：升出的 tab 条在设置层覆盖范围之外，会从顶栏残留露出', () => {
    expect(liftsIntoTitleRow({ titleRow: true, isMobile: false, settingsOpen: true })).toBe(false);
  });
});
