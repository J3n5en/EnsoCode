import { describe, expect, it } from 'vitest';
import {
  GIT_GRAPH_COLORS,
  GIT_GRAPH_LANE_OFFSET,
  GIT_GRAPH_LANE_WIDTH,
  GIT_GRAPH_MIN_STRIP_WIDTH,
  gitGraphColor,
  gitGraphLaneCenter,
  gitGraphLanePath,
  gitGraphStripWidth,
} from './GitHistoryGraphLanes';
import { buildGitGraph, type GitGraphRow, hasHeadRef } from './gitHistoryGraph';

/** 用「hash:父1 父2」写历史，按新 → 旧排列，和 git log 的输出顺序一致 */
const history = (...lines: string[]) =>
  lines.map((line) => {
    const [hash, parents = ''] = line.split(':');
    return { hash, parents: parents.split(' ').filter(Boolean) };
  });

const laneOf = (rows: GitGraphRow[]) => rows.map((row) => row.lane);

describe('buildGitGraph 线性历史', () => {
  it('一条直线只占一列，每行把圆点连到下一行同一列', () => {
    const rows = buildGitGraph(history('c: b', 'b: a', 'a:'));

    expect(laneOf(rows)).toEqual([0, 0, 0]);
    expect(rows.map((row) => row.columns)).toEqual([1, 1, 1]);
    // 顶端提交上面没有线；根提交下面没有线
    expect(rows[0].segments).toEqual([{ from: null, to: 0, color: 0 }]);
    expect(rows[1].segments).toEqual([
      { from: 0, to: null, color: 0 },
      { from: null, to: 0, color: 0 },
    ]);
    expect(rows[2].segments).toEqual([{ from: 0, to: null, color: 0 }]);
  });

  it('只有一个提交时没有连线', () => {
    const rows = buildGitGraph(history('a:'));

    expect(rows).toEqual([{ hash: 'a', lane: 0, color: 0, columns: 1, segments: [] }]);
  });
});

describe('buildGitGraph merge 分叉与合流', () => {
  const merge = history('m: a b', 'a: c', 'b: c', 'c:');

  it('merge 提交向第二条分支分叉，分支在两处合流回主线', () => {
    const rows = buildGitGraph(merge);

    expect(laneOf(rows)).toEqual([0, 0, 1, 0]);
    expect(rows.map((row) => row.columns)).toEqual([2, 2, 2, 2]);
    // m 是合并点：圆点向左下（第一父 a）和右下（第二父 b）各引一条线
    expect(rows[0].segments).toEqual([
      { from: null, to: 0, color: 0 },
      { from: null, to: 1, color: 1 },
    ]);
    // b 的第一父也是 c：圆点所在列继续，同时第一列是过路的 a → c 线
    expect(rows[2].segments).toEqual([
      { from: 1, to: null, color: 1 },
      { from: null, to: 1, color: 1 },
      { from: 0, to: 0, color: 0 },
    ]);
    // c 被两列同时等待：第二列的线斜着并进第一列的圆点
    expect(rows[3].segments).toEqual([
      { from: 0, to: null, color: 0 },
      { from: 1, to: null, color: 1 },
    ]);
  });

  it('父提交去重，重复的父提交只画一条线', () => {
    const [row] = buildGitGraph(history('m: a a', 'a:'));

    expect(row.segments).toEqual([{ from: null, to: 0, color: 0 }]);
  });
});

describe('buildGitGraph 多泳道并行', () => {
  it('三条并行泳道同时展开，最后一起汇进同一个父提交', () => {
    const rows = buildGitGraph(history('o: a b c', 'a: base', 'b: base', 'c: base', 'base:'));

    expect(laneOf(rows)).toEqual([0, 0, 1, 2, 0]);
    expect(rows.map((row) => row.columns)).toEqual([3, 3, 3, 3, 3]);
    expect(rows[0].segments).toEqual([
      { from: null, to: 0, color: 0 },
      { from: null, to: 1, color: 1 },
      { from: null, to: 2, color: 2 },
    ]);
    // 三条线各自的配色索引不同，穿行时保持自己的颜色
    expect(new Set(rows[0].segments.map((segment) => segment.color)).size).toBe(3);
    expect(rows[1].segments).toContainEqual({ from: 2, to: 2, color: 2 });
    expect(rows[3].segments).toEqual([
      { from: 2, to: null, color: 2 },
      { from: null, to: 2, color: 2 },
      { from: 0, to: 0, color: 0 },
      { from: 1, to: 1, color: 1 },
    ]);
    expect(rows[4].segments).toEqual([
      { from: 0, to: null, color: 0 },
      { from: 1, to: null, color: 1 },
      { from: 2, to: null, color: 2 },
    ]);
  });

  it('空出来的泳道可以被后来的提交复用，并换一份配色免得看成一整条线', () => {
    // x 和 y 互不相干：x 走完它的完整链路后，第一列才被 y 复用
    const rows = buildGitGraph(history('x: xp', 'xp:', 'y: yp', 'yp:'));

    expect(laneOf(rows)).toEqual([0, 0, 0, 0]);
    expect(rows.map((row) => row.columns)).toEqual([1, 1, 1, 1]);
    expect(rows.map((row) => row.color)).toEqual([0, 0, 1, 1]);
  });

  it('父提交已经画过（乱序输入）时不再开一条永远等不到它的泳道', () => {
    // 时钟偏移会让 git 把一个父提交排到另一个子提交前面，这是那种顺序
    const rows = buildGitGraph(history('m: a b', 'a: p', 'p:', 'b: p'));

    // b 的父提交 p 已经画过：b 那一列到此为止，没有指向下方的线
    expect(rows[3].segments).toEqual([{ from: 1, to: null, color: 1 }]);
    expect(rows[3].columns).toBe(2);
  });
});

describe('buildGitGraph 分页边界', () => {
  const page1 = history('d: c', 'c: b');
  const page2 = history('b: a', 'a:');

  it('两页拼起来重算，第一页的每一行逐字段不变', () => {
    expect(buildGitGraph([...page1, ...page2]).slice(0, page1.length)).toEqual(
      buildGitGraph(page1)
    );
  });

  it('跨页续接的提交留在原来的泳道，不会跳到新列', () => {
    const first = buildGitGraph(page1);
    const all = buildGitGraph([...page1, ...page2]);

    expect(laneOf(first)).toEqual([0, 0]);
    expect(laneOf(all)).toEqual([0, 0, 0, 0]);
    // 第一页最后一行把线留在了第一列，第二页第一行从第一列接上
    expect(first[1].segments.at(-1)).toEqual({ from: null, to: 0, color: 0 });
    expect(all[2].segments[0]).toEqual({ from: 0, to: null, color: 0 });
  });

  it('merge 落在第一页、两条分支都在第二页时，第二条泳道不会缩回去', () => {
    const head = history('m: a b');
    const branches = history('a: c', 'b: c', 'c:');
    const first = buildGitGraph(head);
    const all = buildGitGraph([...head, ...branches]);

    // 单看第一页，merge 已经把两条泳道张开
    expect(first[0].segments).toEqual([
      { from: null, to: 0, color: 0 },
      { from: null, to: 1, color: 1 },
    ]);
    expect(all.slice(0, head.length)).toEqual(first);
    expect(laneOf(all)).toEqual([0, 0, 1, 0]);
  });
});

describe('buildGitGraph 边界输入', () => {
  it('空历史返回空数组', () => {
    expect(buildGitGraph([])).toEqual([]);
  });

  it('父提交不在已拉到的历史里时，留下一条通向底部的打开泳道', () => {
    const rows = buildGitGraph(history('a: missing'));

    expect(rows[0].segments).toEqual([{ from: null, to: 0, color: 0 }]);
    expect(rows[0].columns).toBe(1);
  });
});

describe('泳道配色与几何常量', () => {
  it('配色是 EnsoAI 的 8 色，顺序固定，索引超过 8 后回绕', () => {
    expect(GIT_GRAPH_COLORS).toEqual([
      'var(--color-blue-500)',
      'var(--color-violet-700)',
      '#EA5C00',
      '#FFB000',
      '#DC267F',
      '#994F00',
      '#40B0A6',
      '#B66DFF',
    ]);
    expect(gitGraphColor(0)).toBe('var(--color-blue-500)');
    expect(gitGraphColor(7)).toBe('#B66DFF');
    expect(gitGraphColor(8)).toBe(gitGraphColor(0));
    expect(gitGraphColor(9)).toBe(gitGraphColor(1));
    expect(gitGraphColor(15)).toBe(gitGraphColor(7));
  });

  it('列宽 11，列中心 x = 6 + column * 11', () => {
    expect(GIT_GRAPH_LANE_WIDTH).toBe(11);
    expect(GIT_GRAPH_LANE_OFFSET).toBe(6);
    expect(GIT_GRAPH_MIN_STRIP_WIDTH).toBe(22);
    expect(gitGraphLaneCenter(0)).toBe(6);
    expect(gitGraphLaneCenter(1)).toBe(17);
    expect(gitGraphLaneCenter(2)).toBe(28);
  });

  it('泳道列宽取全局最大列数：max(22, 6 + (maxColumns - 1) * 11 + 6)', () => {
    expect(gitGraphStripWidth(1)).toBe(22);
    expect(gitGraphStripWidth(2)).toBe(23);
    expect(gitGraphStripWidth(3)).toBe(34);
    expect(gitGraphStripWidth(0)).toBe(22);
  });

  it('泳道路径：同列画直线，换列画三次贝塞尔曲线', () => {
    // 圆点往下同列
    expect(gitGraphLanePath(null, 0, 0)).toBe('M 6 50 L 6 100');
    // 上一行同列下来进圆点
    expect(gitGraphLanePath(0, null, 0)).toBe('M 6 0 L 6 50');
    // 圆点向右下分叉
    expect(gitGraphLanePath(null, 1, 0)).toBe('M 6 50 C 6 75, 17 75, 17 100');
    // 右侧泳道斜着并进左侧圆点
    expect(gitGraphLanePath(1, null, 0)).toBe('M 17 0 C 17 25, 6 25, 6 50');
  });

  it('HEAD 标记按 refs 里的 head 类型识别', () => {
    expect(hasHeadRef([{ kind: 'head' }])).toBe(true);
    expect(hasHeadRef([{ kind: 'local' }, { kind: 'tag' }])).toBe(false);
    expect(hasHeadRef([])).toBe(false);
  });
});
