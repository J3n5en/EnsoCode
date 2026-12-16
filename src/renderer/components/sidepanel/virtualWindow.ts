/**
 * 虚拟滚动的可见窗口计算。
 *
 * 纯函数：只吃滚动位置、已知行高和行数，不碰 DOM。行高还没量到的行按估算值算，
 * 所以列表长度变化、某一行展开变高、量到新行高之后重算，都只是换一组入参。
 */

export interface VirtualWindowInput {
  /** 数据行数 */
  count: number;
  /** 已量到的行高（px），按行号索引；缺项或非正数表示还没量到，按 estimate 算 */
  heights?: readonly (number | undefined)[];
  /** 还没量到的行的估算高度（px） */
  estimate: number;
  /** 滚动容器当前的 scrollTop */
  scrollTop: number;
  /** 滚动容器可视高度；<= 0 表示还不知道（未布局、测试环境），此时不裁剪、整段渲染 */
  viewport: number;
  /** 可视窗口上下各多渲染的行数 */
  overscan?: number;
}

export interface VirtualWindow {
  /** 首个要渲染的行（含） */
  start: number;
  /** 末个要渲染的行（不含） */
  end: number;
  /** 渲染区之上要撑出来的高度 */
  offsetTop: number;
  /** 渲染区之下要撑出来的高度 */
  offsetBottom: number;
  /** 按当前已知行高算出的总高度 */
  total: number;
}

function rowHeight(
  heights: readonly (number | undefined)[] | undefined,
  index: number,
  estimate: number
) {
  const height = heights?.[index];
  return typeof height === 'number' && height > 0 ? height : estimate;
}

/** 第一个「下边缘越过 top」的行；没有就返回 rows */
function firstRowEndingAfter(offsets: readonly number[], rows: number, top: number) {
  let low = 0;
  let high = rows;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (offsets[middle + 1] <= top) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** 第一个「上边缘落在 bottom 上或之后」的行，也就是可视区的开区间右端 */
function firstRowStartingAt(offsets: readonly number[], rows: number, bottom: number) {
  let low = 0;
  let high = rows;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (offsets[middle] < bottom) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function virtualWindow({
  count,
  heights,
  estimate,
  scrollTop,
  viewport,
  overscan = 0,
}: VirtualWindowInput): VirtualWindow {
  const rows = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (rows === 0) return { start: 0, end: 0, offsetTop: 0, offsetBottom: 0, total: 0 };

  const fallback = Number.isFinite(estimate) && estimate > 0 ? estimate : 0;
  // 前缀和：offsets[i] 是第 i 行的上边缘，offsets[rows] 是总高
  const offsets = new Array<number>(rows + 1);
  offsets[0] = 0;
  for (let index = 0; index < rows; index += 1) {
    offsets[index + 1] = offsets[index] + rowHeight(heights, index, fallback);
  }
  const total = offsets[rows];

  // 视口高度还不知道：不裁剪，让调用方先把内容铺出来再量
  if (!(viewport > 0)) return { start: 0, end: rows, offsetTop: 0, offsetBottom: 0, total };
  // 一行的高度都算不出来（估算值也没有）：裁剪只会渲染出空白，索性整段渲染
  if (!(total > 0)) return { start: 0, end: rows, offsetTop: 0, offsetBottom: 0, total };

  const top = Math.min(Math.max(Number.isFinite(scrollTop) ? scrollTop : 0, 0), total);
  const pad = Math.max(0, Math.floor(Number.isFinite(overscan) ? overscan : 0));
  const first = firstRowEndingAfter(offsets, rows, top);
  const visibleEnd = firstRowStartingAt(offsets, rows, top + viewport);

  const start = Math.max(0, first - pad);
  const end = Math.min(rows, Math.max(visibleEnd, start + 1) + pad);
  return { start, end, offsetTop: offsets[start], offsetBottom: total - offsets[end], total };
}
