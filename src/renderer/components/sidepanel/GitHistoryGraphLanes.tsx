import { Fragment } from 'react';
import { cn } from '@/lib/utils';
import type { GitGraphRow, GitGraphSegment } from './gitHistoryGraph';

/** 每列泳道占的宽度 */
export const GIT_GRAPH_LANE_WIDTH = 11;
/** 第一列泳道中心到泳道列左边缘的距离 */
export const GIT_GRAPH_LANE_OFFSET = 6;
/** 泳道列的最小宽度 */
export const GIT_GRAPH_MIN_STRIP_WIDTH = 22;
/** 行首按钮的 px-2：泳道列在按钮内，行容器和展开区里的绝对连线要加上它才对得齐 */
const GIT_GRAPH_TRIGGER_PADDING_LEFT = '0.5rem';

/**
 * 泳道配色（与 EnsoAI 同一套 8 色，索引按颜色号对 8 取模）。
 * 前两个用主题变量，浅色和深色主题下都能看清。
 */
export const GIT_GRAPH_COLORS = [
  'var(--color-blue-500)',
  'var(--color-violet-700)',
  '#EA5C00',
  '#FFB000',
  '#DC267F',
  '#994F00',
  '#40B0A6',
  '#B66DFF',
] as const;

export function gitGraphColor(color: number) {
  return GIT_GRAPH_COLORS[color % GIT_GRAPH_COLORS.length];
}

/** 第 column 列泳道的中心 x（从左边缘算起） */
export function gitGraphLaneCenter(column: number) {
  return GIT_GRAPH_LANE_OFFSET + column * GIT_GRAPH_LANE_WIDTH;
}

function rowLaneLeft(column: number) {
  return `calc(${GIT_GRAPH_TRIGGER_PADDING_LEFT} + ${gitGraphLaneCenter(column)}px)`;
}

/** 所有行共用同一份最大列数算出来的泳道列宽度 */
export function gitGraphStripWidth(maxColumns: number) {
  return Math.max(
    GIT_GRAPH_MIN_STRIP_WIDTH,
    GIT_GRAPH_LANE_OFFSET +
      Math.max(0, maxColumns - 1) * GIT_GRAPH_LANE_WIDTH +
      GIT_GRAPH_LANE_OFFSET
  );
}

/**
 * 一行里的泳道线路径：y 坐标是 0..100 的行内百分比空间，圆点中心在 50。
 * 同列画直线，换列画三次贝塞尔曲线。
 */
export function gitGraphLanePath(from: number | null, to: number | null, dotLane: number) {
  const x1 = gitGraphLaneCenter(from ?? dotLane);
  const y1 = from === null ? 50 : 0;
  const x2 = gitGraphLaneCenter(to ?? dotLane);
  const y2 = to === null ? 50 : 100;
  if (x1 === x2) return `M ${x1} ${y1} L ${x2} ${y2}`;
  const midY = (y1 + y2) / 2;
  return `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
}

/** 穿行整行的直线：从上一行同列下来、直接连到下一行同列 */
const isThrough = (from: number | null, to: number | null) => from !== null && from === to;

/** 一行里每个段线最多出现一次（同列同端点去重过），端点加配色就是它的稳定身份 */
const segmentKey = (segment: GitGraphSegment) =>
  `${segment.from}:${segment.to}:${segment.color}:${segment.kind}`;

function LaneStripe({ column, color }: { column: number; color: number }) {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute top-0 bottom-0 w-[2px] -translate-x-1/2"
      style={{ left: rowLaneLeft(column), backgroundColor: gitGraphColor(color) }}
    />
  );
}

/** 图表行底部 2px 行距上的连线桥，保持上下两行的线连续 */
function LaneGapBridge({
  column,
  color,
  inset = false,
}: {
  column: number;
  color: number;
  /** 挂在行容器/展开区上时用行坐标；挂在泳道列里时用列内坐标 */
  inset?: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute top-full h-0.5 w-[2px] -translate-x-1/2"
      style={{
        left: inset ? rowLaneLeft(column) : gitGraphLaneCenter(column),
        backgroundColor: gitGraphColor(color),
      }}
    />
  );
}

/**
 * 穿行整行的泳道线。挂到行容器上（撑满整行，含展开出来的改动文件），
 * 所以展开某一行时这些线不会断。
 */
export function GitHistoryGraphThrough({ row }: { row: GitGraphRow }) {
  return (
    <>
      {row.segments.map((segment) =>
        isThrough(segment.from, segment.to) ? (
          <LaneStripe key={segmentKey(segment)} column={segment.from ?? 0} color={segment.color} />
        ) : null
      )}
    </>
  );
}

/**
 * 泳道列：圆点、分叉、合流。高度跟着行首按钮拉伸，y 轴用百分比，
 * 所以字号变大时圆点仍在行首正中、分叉仍落在行首的上下边缘。
 */
export function GitHistoryGraphStrip({
  row,
  maxColumns,
  isHead = false,
  isSelected = false,
}: {
  row: GitGraphRow;
  maxColumns: number;
  isHead?: boolean;
  isSelected?: boolean;
}) {
  const width = gitGraphStripWidth(maxColumns);
  const dot = gitGraphLaneCenter(row.lane);
  const isVirtual = row.kind === 'incoming' || row.kind === 'outgoing';
  const isHollow = isHead || isVirtual;

  return (
    <div className="relative shrink-0 self-stretch" style={{ width }}>
      <svg
        aria-hidden="true"
        className="absolute inset-0 h-full w-full"
        viewBox={`0 0 ${width} 100`}
        preserveAspectRatio="none"
      >
        {row.segments.map((segment) =>
          isThrough(segment.from, segment.to) ? null : (
            <path
              key={segmentKey(segment)}
              d={gitGraphLanePath(segment.from, segment.to, row.lane)}
              fill="none"
              stroke={gitGraphColor(segment.color)}
              strokeWidth={2}
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          )
        )}
      </svg>
      <svg
        aria-hidden="true"
        className="pointer-events-none absolute size-3 -translate-x-1/2 -translate-y-1/2"
        style={{ left: dot, top: '50%' }}
        viewBox="0 0 12 12"
      >
        <circle
          cx={6}
          cy={6}
          r={isVirtual ? 5 : 4}
          className={cn(
            isHollow && 'fill-background group-hover:fill-accent',
            isHollow && isSelected && 'fill-accent'
          )}
          fill={isHollow ? undefined : gitGraphColor(row.color)}
          stroke={gitGraphColor(row.color)}
          strokeDasharray={isVirtual ? '3 2' : undefined}
          strokeWidth={isVirtual ? 1.5 : isHead ? 2 : 0}
        />
      </svg>
      {row.segments.map((segment) =>
        !isThrough(segment.from, segment.to) && segment.to !== null ? (
          <LaneGapBridge
            key={`gap-${segmentKey(segment)}`}
            column={segment.to}
            color={segment.color}
          />
        ) : null
      )}
    </div>
  );
}

/**
 * 圆点往下那段直线在行首之下的部分。挂到展开出来的改动文件那层上，它的上边缘
 * 正好是行首的下边缘，所以线接得上，也不需要去量行高。
 */
export function GitHistoryGraphTail({ row }: { row: GitGraphRow }) {
  return (
    <>
      {row.segments.map((segment) =>
        segment.from === null && segment.to !== null ? (
          <Fragment key={segmentKey(segment)}>
            <LaneStripe column={segment.to} color={segment.color} />
            <LaneGapBridge column={segment.to} color={segment.color} inset />
          </Fragment>
        ) : null
      )}
    </>
  );
}
