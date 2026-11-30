/**
 * 面板是否升进窗口顶栏行：升出工作区的那段在设置层覆盖范围（内容区 inset-0）之外，
 * 设置打开时工作区只加 invisible，而 dockview 的 .dv-view 自带 visible 打穿继承，
 * tab 条会残留在顶栏。设置开着时回落进工作区，随它一起藏起来。
 */
export function liftsIntoTitleRow(input: {
  titleRow: boolean;
  isMobile: boolean;
  settingsOpen: boolean;
}): boolean {
  return input.titleRow && !input.isMobile && !input.settingsOpen;
}

type Edges = Pick<DOMRect, 'top' | 'right'>;

/**
 * 分组相对 dock 的位置：top = tab 条和窗口顶栏同一行（上下分屏的下面那组不是），
 * topRight = 还挨着顶栏右端（接管面板开关的那组）。按 1px 容差吸收缩放带来的小数像素。
 */
export function groupPlacement(dock: Edges, group: Edges): { top: boolean; topRight: boolean } {
  const top = Math.abs(group.top - dock.top) < 1;
  return { top, topRight: top && Math.abs(group.right - dock.right) < 1 };
}
