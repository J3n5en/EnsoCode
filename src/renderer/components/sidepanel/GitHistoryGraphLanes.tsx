import type { GitGraphRow, GitGraphSegment } from './gitHistoryGraph';

/** 每列泳道占的宽度 */
const LANE_WIDTH = 12;

/**
 * 泳道配色：中亮度、中等彩度，浅色和深色主题下都在背景之上看得清，
 * 相邻两列的色相拉开，merge 分叉出去的线一眼能和主线区分。
 */
const LANE_COLORS = [
  'oklch(0.62 0.16 280)',
  'oklch(0.68 0.15 45)',
  'oklch(0.6 0.13 155)',
  'oklch(0.64 0.15 235)',
  'oklch(0.64 0.17 340)',
  'oklch(0.62 0.13 100)',
];

function laneColor(color: number) {
  return LANE_COLORS[color % LANE_COLORS.length];
}

/** 泳道列占的宽度，列表行要用它让出位置 */
export function gitGraphStripWidth(columns: number) {
  return columns * LANE_WIDTH;
}

const laneCenter = (column: number) => column * LANE_WIDTH + LANE_WIDTH / 2;

/** 穿行整行的直线：从上一行同列下来、直接连到下一行同列 */
const isThrough = (from: number | null, to: number | null) => from !== null && from === to;

/** 一行里每个段线最多出现一次（同列同端点去重过），端点加配色就是它的稳定身份 */
const segmentKey = (segment: GitGraphSegment) => `${segment.from}:${segment.to}:${segment.color}`;

function LaneStripe({ column, color }: { column: number; color: number }) {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute top-0 bottom-0 w-[1.5px] -translate-x-1/2"
      style={{ left: laneCenter(column), backgroundColor: laneColor(color) }}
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
export function GitHistoryGraphStrip({ row }: { row: GitGraphRow }) {
  const width = gitGraphStripWidth(row.columns);
  const dot = laneCenter(row.lane);

  return (
    <div className="relative shrink-0" style={{ width }}>
      <svg
        aria-hidden="true"
        className="absolute inset-0 h-full w-full"
        viewBox={`0 0 ${width} 100`}
        preserveAspectRatio="none"
      >
        {row.segments.map((segment) =>
          isThrough(segment.from, segment.to) ? null : (
            <line
              key={segmentKey(segment)}
              x1={segment.from === null ? dot : laneCenter(segment.from)}
              y1={segment.from === null ? 50 : 0}
              x2={segment.to === null ? dot : laneCenter(segment.to)}
              y2={segment.to === null ? 50 : 100}
              stroke={laneColor(segment.color)}
              strokeWidth={1.5}
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          )
        )}
      </svg>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute size-[7px] -translate-x-1/2 -translate-y-1/2 rounded-full"
        style={{ left: dot, top: '50%', backgroundColor: laneColor(row.color) }}
      />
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
          <LaneStripe key={segmentKey(segment)} column={segment.to} color={segment.color} />
        ) : null
      )}
    </>
  );
}
