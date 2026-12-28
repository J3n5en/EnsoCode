import type {
  GitGraphReference,
  GitGraphRefs,
  GitGraphRowKind,
  GitGraphSegmentKind,
  GitHistoryEntry,
  GitHistoryRef,
} from '@shared/types/git';

/** 固定角色配色：0/1/2 留给 current/remote/base，其余泳道从 3 到 7 循环 */
export const GIT_GRAPH_COLOR = {
  current: 0,
  remote: 1,
  base: 2,
  firstExtra: 3,
  lastExtra: 7,
} as const;

export const GIT_GRAPH_INCOMING_CHANGES_ID = 'scm-graph-incoming-changes';
export const GIT_GRAPH_OUTGOING_CHANGES_ID = 'scm-graph-outgoing-changes';

export const EMPTY_GIT_GRAPH_REFS: GitGraphRefs = {
  current: null,
  remote: null,
  base: null,
};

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
  kind: GitGraphSegmentKind;
}

export interface GitGraphRow {
  hash: string;
  kind: GitGraphRowKind;
  /** 提交圆点所在的泳道列，从 0 开始 */
  lane: number;
  /** 圆点的配色索引，等于该泳道的索引 */
  color: number;
  /** 本行要画出的泳道列数，用来给左侧泳道列留宽 */
  columns: number;
  segments: GitGraphSegment[];
  /** 虚拟 incoming/outgoing 行显示的引用名 */
  referenceName?: string;
}

export type GitGraphCommit = Pick<GitHistoryEntry, 'hash' | 'parents'> & {
  references?: readonly Pick<GitGraphReference, 'id'>[];
};

export interface GitGraphOptions {
  refs?: GitGraphRefs | null;
  mergeBase?: string | null;
}

/** 一列泳道正在等待渲染的提交。列空出来（null）之后可以被后面的提交复用。 */
type GitGraphLane = { hash: string; color: number; remote?: boolean };

interface BuiltRow {
  inputLanes: (GitGraphLane | null)[];
  outputLanes: (GitGraphLane | null)[];
  row: GitGraphRow;
  parents: readonly string[];
}

function cloneLanes(lanes: readonly (GitGraphLane | null)[]): (GitGraphLane | null)[] {
  return lanes.map((lane) => (lane ? { ...lane } : null));
}

function addPassThroughSegments(
  segments: GitGraphSegment[],
  inputLanes: readonly (GitGraphLane | null)[],
  outputLanes: readonly (GitGraphLane | null)[],
  excludeLane: number
): void {
  const columns = Math.max(inputLanes.length, outputLanes.length);
  for (let column = 0; column < columns; column += 1) {
    if (column === excludeLane) continue;
    const input = inputLanes[column];
    const output = outputLanes[column];
    if (!input || !output || input.hash !== output.hash) continue;
    segments.push({ from: column, to: column, color: input.color, kind: 'straight' });
  }
}

/**
 * 把按「新 → 旧」排好的提交切成泳道图的一行一行。
 *
 * 固定角色配色对齐 EnsoAI：0/1/2 分别是 current/remote/base，额外泳道从 3..7 循环。
 * 布局完成后再按 EnsoAI 的规则在 merge-base 前插入 incoming 虚拟行、在 HEAD 前插入
 * outgoing 虚拟行；虚拟行只描述远端/本地领先的改动，不参与提交列表数据。
 */
export function buildGitGraph(
  commits: readonly GitGraphCommit[],
  options: GitGraphOptions = {}
): GitGraphRow[] {
  const refs = options.refs ?? EMPTY_GIT_GRAPH_REFS;
  const mergeBase = options.mergeBase ?? null;
  const commitsByHash = new Map<string, GitGraphCommit>();
  for (const commit of commits) {
    if (!commitsByHash.has(commit.hash)) commitsByHash.set(commit.hash, commit);
  }
  const knownHashes = new Set(commitsByHash.keys());
  const colorMap = new Map<string, number>();
  if (refs.base) colorMap.set(refs.base.id, GIT_GRAPH_COLOR.base);
  if (refs.remote) colorMap.set(refs.remote.id, GIT_GRAPH_COLOR.remote);
  if (refs.current) colorMap.set(refs.current.id, GIT_GRAPH_COLOR.current);
  const referenceColor = (commit: GitGraphCommit | undefined): number | undefined => {
    for (const reference of commit?.references ?? []) {
      const color = colorMap.get(reference.id);
      if (color !== undefined) return color;
    }
    return undefined;
  };
  let nextExtraColor: number = GIT_GRAPH_COLOR.firstExtra;
  const allocateExtraColor = () => {
    const color = nextExtraColor;
    nextExtraColor =
      nextExtraColor >= GIT_GRAPH_COLOR.lastExtra ? GIT_GRAPH_COLOR.firstExtra : nextExtraColor + 1;
    return color;
  };

  const lanes: (GitGraphLane | null)[] = [];
  /** 已经画过的提交。正常的拓扑序下用不到，乱序输入时不至于留下永远等不到的空泳道。 */
  const drawn = new Set<string>();
  const built: BuiltRow[] = [];

  for (const commit of commits) {
    drawn.add(commit.hash);
    const inputLanes = cloneLanes(lanes);
    const onRemote =
      commit.hash === refs.remote?.revision ||
      inputLanes.some((lane) => lane?.hash === commit.hash && lane.remote === true);
    // 进入本行之前的泳道快照：本行所有连线都从这份状态出发
    const incoming = lanes.map((lane) => lane?.hash ?? null);
    const incomingColor = lanes.map((lane) => lane?.color ?? null);

    let lane = incoming.indexOf(commit.hash);
    const continuesFrom = lane !== -1;
    if (!continuesFrom) {
      lane = lanes.indexOf(null);
      if (lane === -1) lane = lanes.length;
    }
    const roleColor = referenceColor(commit);
    const color = continuesFrom
      ? (roleColor ?? incomingColor[lane] ?? allocateExtraColor())
      : (roleColor ?? allocateExtraColor());
    lanes[lane] = { hash: commit.hash, color, ...(onRemote ? { remote: true } : {}) };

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
    if (continuesFrom) {
      segments.push({
        from: lane,
        to: null,
        color: incomingColor[lane] ?? color,
        kind: 'straight',
      });
    }
    for (const column of converging) {
      segments.push({
        from: column,
        to: null,
        color: incomingColor[column] ?? color,
        kind: 'merge',
      });
    }

    for (const [index, parent] of parents.entries()) {
      let target: number;
      if (index === 0) {
        target = lane;
        lanes[target] = { hash: parent, color, ...(onRemote ? { remote: true } : {}) };
      } else {
        const existing = lanes.findIndex((candidate) => candidate?.hash === parent);
        if (existing === -1) {
          const free = lanes.indexOf(null);
          target = free === -1 ? lanes.length : free;
          const parentColor = referenceColor(commitsByHash.get(parent)) ?? allocateExtraColor();
          lanes[target] = {
            hash: parent,
            color: parentColor,
            ...(onRemote ? { remote: true } : {}),
          };
        } else {
          target = existing;
          if (onRemote && !lanes[target]?.remote) {
            lanes[target] = { ...lanes[target]!, remote: true };
          }
        }
      }
      const segmentColor = lanes[target]?.color ?? color;
      const known = knownHashes.has(parent);
      const kind: GitGraphSegmentKind = !known
        ? 'dangling'
        : target === lane
          ? 'straight'
          : index > 0
            ? 'merge'
            : 'branch';
      segments.push({ from: null, to: target, color: segmentColor, kind });
    }
    if (parents.length === 0) lanes[lane] = null;

    // 本行没有碰到的列，从上到下整条穿过去
    for (let column = 0; column < incoming.length; column += 1) {
      if (column === lane || converging.includes(column)) continue;
      const hash = incoming[column];
      if (hash === null || lanes[column]?.hash !== hash) continue;
      segments.push({
        from: column,
        to: column,
        color: incomingColor[column] ?? 0,
        kind: 'straight',
      });
    }

    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop();

    let columns = Math.max(lanes.length, lane + 1);
    for (const segment of segments) {
      columns = Math.max(columns, (segment.from ?? 0) + 1, (segment.to ?? 0) + 1);
    }
    const kind: GitGraphRowKind = commit.hash === refs.current?.revision ? 'HEAD' : 'node';
    built.push({
      inputLanes,
      outputLanes: cloneLanes(lanes),
      row: { hash: commit.hash, kind, lane, color, columns, segments },
      parents,
    });
  }

  addIncomingOutgoingRows(built, refs, mergeBase);
  return built.map((item) => item.row);
}

function addIncomingOutgoingRows(
  built: BuiltRow[],
  refs: GitGraphRefs,
  mergeBase: string | null
): void {
  if (
    !refs.current ||
    !refs.remote ||
    refs.current.revision === refs.remote.revision ||
    !mergeBase
  ) {
    return;
  }

  if (refs.remote.revision !== mergeBase) {
    let beforeIndex = -1;
    for (let index = built.length - 1; index >= 0; index -= 1) {
      if (built[index].outputLanes.some((lane) => lane?.hash === mergeBase)) {
        beforeIndex = index;
        break;
      }
    }
    const afterIndex = built.findIndex((item) => item.row.hash === mergeBase);
    if (beforeIndex >= 0 && afterIndex >= 0) {
      const before = built[beforeIndex];
      const mergeBaseRow = built[afterIndex];
      const incomingAlreadyMerged =
        before.parents.length === 2 && before.parents.includes(mergeBase);
      if (!incomingAlreadyMerged) {
        const candidates = before.outputLanes
          .map((lane, index) => ({ lane, index }))
          .filter((entry) => entry.lane?.hash === mergeBase);
        const chosen =
          candidates.find((entry) => entry.lane?.remote) ??
          candidates.find((entry) => entry.lane?.color === GIT_GRAPH_COLOR.remote) ??
          candidates.find(
            (entry) =>
              entry.lane &&
              entry.lane.color !== GIT_GRAPH_COLOR.current &&
              entry.lane.color !== GIT_GRAPH_COLOR.base
          ) ??
          candidates[0];
        if (chosen) {
          const lane = chosen.index;
          before.outputLanes = before.outputLanes.map((entry, index) =>
            index === lane && entry ? { ...entry, hash: GIT_GRAPH_INCOMING_CHANGES_ID } : entry
          );
          const inputLanes = cloneLanes(before.outputLanes);
          const outputLanes = cloneLanes(mergeBaseRow.inputLanes);
          // 第一父提交在原列继续往下画（与 EnsoAI 的 parentIndex === 0 ? column 一致）；
          // merge-base 行会在这一列接上或并回某个已有泳道。
          const target = lane;
          const segments: GitGraphSegment[] = [
            { from: lane, to: null, color: GIT_GRAPH_COLOR.remote, kind: 'straight' },
            {
              from: null,
              to: target,
              color: GIT_GRAPH_COLOR.remote,
              kind: 'straight',
            },
          ];
          addPassThroughSegments(segments, inputLanes, outputLanes, lane);
          let columns = Math.max(inputLanes.length, outputLanes.length, lane + 1, target + 1);
          for (const segment of segments) {
            columns = Math.max(columns, (segment.from ?? 0) + 1, (segment.to ?? 0) + 1);
          }
          built.splice(afterIndex, 0, {
            inputLanes,
            outputLanes,
            row: {
              hash: GIT_GRAPH_INCOMING_CHANGES_ID,
              kind: 'incoming',
              lane,
              color: GIT_GRAPH_COLOR.remote,
              columns,
              segments,
              referenceName: refs.remote.name,
            },
            parents: [mergeBase],
          });
        }
      }
    }
  }

  if (refs.current.revision !== mergeBase) {
    const headIndex = built.findIndex(
      (item) => item.row.kind === 'HEAD' && item.row.hash === refs.current?.revision
    );
    if (headIndex < 0) return;
    const head = built[headIndex];
    const inputLanes = cloneLanes(head.inputLanes);
    const lane = head.row.lane;
    const continuingLane = inputLanes[lane];
    const continuesFrom = continuingLane?.hash === refs.current.revision;
    const outputLanes = cloneLanes(inputLanes);
    if (lane < outputLanes.length) {
      outputLanes[lane] = { hash: refs.current.revision, color: GIT_GRAPH_COLOR.current };
    } else {
      outputLanes.push({ hash: refs.current.revision, color: GIT_GRAPH_COLOR.current });
    }
    const segments: GitGraphSegment[] = [];
    if (continuesFrom) {
      segments.push({
        from: lane,
        to: null,
        color: continuingLane?.color ?? GIT_GRAPH_COLOR.current,
        kind: 'straight',
      });
    }
    segments.push({
      from: null,
      to: lane,
      color: GIT_GRAPH_COLOR.current,
      kind: 'straight',
    });
    addPassThroughSegments(segments, inputLanes, outputLanes, lane);
    let columns = Math.max(outputLanes.length, lane + 1);
    for (const segment of segments) {
      columns = Math.max(columns, (segment.from ?? 0) + 1, (segment.to ?? 0) + 1);
    }
    // outgoing 圆点下方的线接到 HEAD 行；HEAD 原本不是从上方延续进来时补一条入圆点的线。
    if (
      !continuesFrom &&
      !head.row.segments.some((segment) => segment.from === lane && segment.to === null)
    ) {
      head.row.segments.unshift({
        from: lane,
        to: null,
        color: GIT_GRAPH_COLOR.current,
        kind: 'straight',
      });
      head.row.columns = Math.max(head.row.columns, lane + 1);
    }
    built.splice(headIndex, 0, {
      inputLanes,
      outputLanes,
      row: {
        hash: GIT_GRAPH_OUTGOING_CHANGES_ID,
        kind: 'outgoing',
        lane,
        color: GIT_GRAPH_COLOR.current,
        columns,
        segments,
        referenceName: refs.current.name,
      },
      parents: [refs.current.revision],
    });
  }
}
