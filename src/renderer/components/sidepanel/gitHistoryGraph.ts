import type { GitHistoryEntry, GitHistoryRef } from '@shared/types/git';

/** 这一行的 refs 是否带当前签出的 HEAD（图上画成空心圆环） */
export function hasHeadRef(refs: readonly Pick<GitHistoryRef, 'kind'>[]): boolean {
  return refs.some((ref) => ref.kind === 'head');
}

/**
 * 泳道图里的一段线。null 表示端点落在提交圆点上：`from` 为 null 表示从本行圆点出发，
 * `to` 为 null 表示汇入本行圆点。
 */
export interface GitGraphSegment {
  from: number | null;
  to: number | null;
  /** 配色索引。同一段线从出现到消失保持同一个索引，merge 分出去的那条另有索引。 */
  color: number;
}

export interface GitGraphRow {
  hash: string;
  /** 提交圆点所在的泳道列，从 0 开始 */
  lane: number;
  /** 圆点的配色索引，等于该泳道的索引 */
  color: number;
  /** 本行要画出的泳道列数，用来给左侧泳道列留宽 */
  columns: number;
  segments: GitGraphSegment[];
}

type GitGraphCommit = Pick<GitHistoryEntry, 'hash' | 'parents'>;

/** 一列泳道正在等待渲染的提交。列空出来（null）之后可以被后面的提交复用。 */
type GitGraphLane = { hash: string; color: number };

/**
 * 把按「新 → 旧」排好的提交切成泳道图的一行一行。
 *
 * 算法只做一次前向扫描，没有任何跨行状态泄漏到结果之外：
 *   1. 每列泳道记住「下一个该出现在这一列的提交」。提交落到它已经在等的那一列；
 *      如果没有列在等它（分支尖端、或只拉到了一部分历史），就占用第一个空列。
 *   2. 第一个父提交留在本列继续往下画；其余父提交（merge）另开一列，
 *      除非已经有别的列在等同一个父提交 —— 那样就是合流，画一条斜线并进那一列。
 *   3. 没有父提交（根提交 / 浅克隆边界）就释放本列。
 *
 * 因为结果只依赖已经走过的提交，跨页续接时把两页拼起来重算，前一页的行逐字段不变，
 * 泳道不会在分页边界上跳变。这也意味着这个函数必须按累计后的完整列表调用。
 */
export function buildGitGraph(commits: readonly GitGraphCommit[]): GitGraphRow[] {
  const lanes: (GitGraphLane | null)[] = [];
  /** 已经画过的提交。正常的拓扑序下用不到，乱序输入时不至于留下永远等不到的空泳道。 */
  const drawn = new Set<string>();
  let nextColor = 0;
  const rows: GitGraphRow[] = [];

  for (const commit of commits) {
    drawn.add(commit.hash);
    // 进入本行之前的泳道快照：本行所有连线都从这份状态出发
    const incoming = lanes.map((lane) => lane?.hash ?? null);
    const incomingColor = lanes.map((lane) => lane?.color ?? null);

    let lane = incoming.indexOf(commit.hash);
    const continuesFrom = lane !== -1;
    if (!continuesFrom) {
      lane = lanes.indexOf(null);
      if (lane === -1) lane = lanes.length;
    }
    const color = continuesFrom ? (incomingColor[lane] ?? 0) : nextColor;
    if (!continuesFrom) nextColor += 1;
    lanes[lane] = { hash: commit.hash, color };

    // 同一个提交可能被多列同时等待（两条分支在同一处合流）：圆点留在最左那一列，
    // 其余的列画斜线并进来，然后释放。
    const converging: number[] = [];
    for (let column = 0; column < incoming.length; column += 1) {
      if (column !== lane && incoming[column] === commit.hash) converging.push(column);
    }
    for (const column of converging) lanes[column] = null;

    const parents = [...new Set(commit.parents)].filter(
      (parent) => parent.length > 0 && !drawn.has(parent)
    );
    const segments: GitGraphSegment[] = [];
    if (continuesFrom) segments.push({ from: lane, to: null, color });
    for (const column of converging) {
      segments.push({ from: column, to: null, color: incomingColor[column] ?? color });
    }

    for (const [index, parent] of parents.entries()) {
      let target: number;
      if (index === 0) {
        target = lane;
        lanes[target] = { hash: parent, color };
      } else {
        const existing = lanes.findIndex((candidate) => candidate?.hash === parent);
        if (existing === -1) {
          const free = lanes.indexOf(null);
          target = free === -1 ? lanes.length : free;
          lanes[target] = { hash: parent, color: nextColor };
          nextColor += 1;
        } else target = existing;
      }
      segments.push({ from: null, to: target, color: lanes[target]?.color ?? color });
    }
    if (parents.length === 0) lanes[lane] = null;

    // 本行没有碰到的列，从上到下整条穿过去
    for (let column = 0; column < incoming.length; column += 1) {
      if (column === lane || converging.includes(column)) continue;
      const hash = incoming[column];
      if (hash === null || lanes[column]?.hash !== hash) continue;
      segments.push({ from: column, to: column, color: incomingColor[column] ?? 0 });
    }

    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop();

    let columns = Math.max(lanes.length, lane + 1);
    for (const segment of segments) {
      columns = Math.max(columns, (segment.from ?? 0) + 1, (segment.to ?? 0) + 1);
    }
    rows.push({ hash: commit.hash, lane, color, columns, segments });
  }

  return rows;
}
