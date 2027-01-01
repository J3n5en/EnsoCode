import {
  type ComponentPropsWithoutRef,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { cn } from '@/lib/utils';
import { type HeaderActionTier, resolveVisibleHeaderActions } from './sidePanelHeaderOverflow';

export interface SidePanelHeaderActionRailItem {
  id: string;
  tier: HeaderActionTier;
  hideRank?: number;
  content: ReactNode;
}

function findHeaderRow(root: HTMLElement): HTMLElement | null {
  return (
    root.closest<HTMLElement>('.dv-tabs-and-actions-container, .enso-side-dock-header') ??
    root.parentElement
  );
}

function readGap(style: CSSStyleDeclaration): number {
  const columnGap = Number.parseFloat(style.columnGap);
  if (Number.isFinite(columnGap)) return columnGap;
  const gap = Number.parseFloat(style.gap);
  return Number.isFinite(gap) ? gap : 0;
}

function readPadding(style: CSSStyleDeclaration): { left: number; right: number } {
  const left = Number.parseFloat(style.paddingLeft);
  const right = Number.parseFloat(style.paddingRight);
  return {
    left: Number.isFinite(left) ? left : 0,
    right: Number.isFinite(right) ? right : 0,
  };
}

function findRowBranch(root: HTMLElement, row: HTMLElement): HTMLElement {
  let rowBranch: HTMLElement = root;
  while (rowBranch.parentElement && rowBranch.parentElement !== row) {
    rowBranch = rowBranch.parentElement;
  }
  return rowBranch;
}

/** 直接子节点里属于“固定占用”的宽度：排除弹性 void 占位、可滚动标签条与包含本动作栏的那一支；
 *  rowBranch（dockview 的 .dv-right-actions-container）内部还会 prepend tab 溢出下拉等兄弟，也要扣掉。 */
function fixedSiblingsWidth(root: HTMLElement, row: HTMLElement): number {
  const rowBranch = findRowBranch(root, row);
  let total = 0;
  for (const child of Array.from(row.children)) {
    if (child === rowBranch) continue;
    if (!(child instanceof HTMLElement)) continue;
    if (
      child.classList.contains('dv-void-container') ||
      child.classList.contains('dv-tabs-container') ||
      child.classList.contains('dv-scrollable')
    )
      continue;
    total += child.getBoundingClientRect().width;
  }
  if (rowBranch !== root && rowBranch.parentElement === row) {
    let innerBranch: HTMLElement = root;
    while (innerBranch.parentElement && innerBranch.parentElement !== rowBranch) {
      innerBranch = innerBranch.parentElement;
    }
    for (const child of Array.from(rowBranch.children)) {
      if (child === innerBranch) continue;
      if (!(child instanceof HTMLElement)) continue;
      total += child.getBoundingClientRect().width;
    }
  }
  return total;
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

/**
 * 顶栏动作排：所有动作只显示图标，宽度足够时常显；容器宽度不足时按 tier 依次隐藏。
 * 容器宽度与按钮宽度都来自真实布局测量（ResizeObserver + getBoundingClientRect），
 * 不写死面板宽度阈值，缩放/语言/字号变化时依然成立。
 */
export function SidePanelHeaderActionRail({
  actions,
  trailing,
  className,
  ...rest
}: Omit<ComponentPropsWithoutRef<'div'>, 'children'> & {
  actions: readonly SidePanelHeaderActionRailItem[];
  /** Windows 顶栏态：紧挨原生窗口按钮的安全占位 */
  trailing?: ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const widthsRef = useRef(new Map<string, number>());
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const measureRef = useRef<() => void>(() => {});
  const hasTrailing = Boolean(trailing);

  measureRef.current = () => {
    const root = rootRef.current;
    if (!root) return;
    const row = findHeaderRow(root);
    if (!row) return;
    if (row.clientWidth === 0 && row.clientHeight === 0) return;
    const rowStyle = window.getComputedStyle(row);
    const padding = readPadding(rowStyle);
    const rowContent = Math.max(0, row.clientWidth - padding.left - padding.right);
    const rootStyle = window.getComputedStyle(root);
    const gap = readGap(rootStyle);
    const fixedOther = fixedSiblingsWidth(root, row);

    for (const element of root.querySelectorAll<HTMLElement>('[data-header-action]')) {
      const id = element.dataset.headerAction;
      if (!id) continue;
      const width = element.getBoundingClientRect().width;
      if (width > 0) widthsRef.current.set(id, width);
    }

    const spacer = root.querySelector<HTMLElement>('[data-header-caption-spacer]');
    const spacerWidth = spacer ? spacer.getBoundingClientRect().width : 0;
    const reserved = spacer ? spacerWidth + gap : 0;
    const specs = actions.map((action) => ({
      id: action.id,
      tier: action.tier,
      hideRank: action.hideRank,
      width: widthsRef.current.get(action.id) ?? 0,
    }));
    const visible = new Set(
      resolveVisibleHeaderActions({
        availableWidth: Math.max(0, rowContent - fixedOther - reserved),
        actions: specs,
        gap,
      })
    );
    const nextHidden = new Set(
      actions.filter((action) => !visible.has(action.id)).map((action) => action.id)
    );
    setHidden((prev) => (setsEqual(prev, nextHidden) ? prev : nextHidden));
  };

  useLayoutEffect(() => {
    measureRef.current();
  });

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const row = findHeaderRow(root);
    const run = () => measureRef.current();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(run) : null;
    if (observer && row) {
      observer.observe(row);
      const rowBranch = findRowBranch(root, row);
      if (rowBranch !== root) observer.observe(rowBranch);
    }
    const spacer = hasTrailing
      ? root.querySelector<HTMLElement>('[data-header-caption-spacer]')
      : null;
    if (observer && spacer) observer.observe(spacer);
    window.addEventListener('resize', run);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', run);
    };
  }, [hasTrailing]);

  return (
    <div
      ref={rootRef}
      className={cn('flex h-full shrink-0 items-center gap-0.5', className)}
      {...rest}
    >
      <div
        data-side-actions
        className="flex h-full items-center gap-0.5 [-webkit-app-region:no-drag]"
      >
        {actions
          .filter((action) => !hidden.has(action.id))
          .map((action) => (
            <span
              key={action.id}
              data-header-action={action.id}
              className="inline-flex shrink-0 items-center"
            >
              {action.content}
            </span>
          ))}
      </div>
      {trailing}
    </div>
  );
}
