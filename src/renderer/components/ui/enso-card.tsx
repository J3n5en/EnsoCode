import { ChevronRight } from 'lucide-react';
import {
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type ReactNode,
  useEffect,
  useState,
} from 'react';
import { cn } from '@/lib/utils';

export type EnsoStatusTone = 'neutral' | 'running' | 'pending' | 'ok' | 'warning' | 'error';

const STATUS_TONE_CLASSES: Record<EnsoStatusTone, string> = {
  neutral: 'bg-muted text-muted-foreground',
  running: 'bg-info/15 text-info',
  pending: 'bg-warning/15 text-warning',
  ok: 'bg-success/15 text-success',
  warning: 'bg-warning/15 text-warning',
  error: 'bg-destructive/15 text-destructive',
};

const STATUS_DOT_CLASSES: Record<EnsoStatusTone, string> = {
  neutral: 'bg-muted-foreground/60',
  running: 'bg-info animate-pulse',
  pending: 'bg-warning',
  ok: 'bg-success',
  warning: 'bg-warning',
  error: 'bg-destructive',
};

const ACCENT_RAIL_CLASSES: Record<EnsoStatusTone, string> = {
  neutral: 'bg-border',
  running: 'bg-info/80 animate-pulse',
  pending: 'bg-warning/85',
  ok: 'bg-success/80',
  warning: 'bg-warning/85',
  error: 'bg-destructive/85',
};

export function EnsoStatusPill({
  tone = 'neutral',
  label,
  dot = false,
  className,
}: {
  tone?: EnsoStatusTone;
  label: ReactNode;
  dot?: boolean;
  className?: string;
}) {
  return (
    <span
      data-enso-status-pill={tone}
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-0.5 font-mono text-[11px] leading-[1.35] font-medium tabular-nums',
        STATUS_TONE_CLASSES[tone],
        className
      )}
    >
      {dot && (
        <span aria-hidden className={cn('h-1.5 w-1.5 rounded-full', STATUS_DOT_CLASSES[tone])} />
      )}
      <span>{label}</span>
    </span>
  );
}

export type EnsoCardVariant = 'rail' | 'card' | 'subtle';

const CARD_VARIANT_CLASSES: Record<EnsoCardVariant, string> = {
  rail: 'rounded-xl border border-border/65 bg-card text-card-foreground transition-colors hover:border-border',
  card: 'rounded-xl border border-border/65 bg-card text-card-foreground',
  subtle: 'rounded-xl border border-border/60 bg-muted/25 text-foreground',
};

export function EnsoCard({
  variant = 'rail',
  accent,
  className,
  children,
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  variant?: EnsoCardVariant;
  /** 左侧 2px 极细语义色条（Raycast/Zed 工坊风核心识别元素） */
  accent?: EnsoStatusTone;
}) {
  return (
    <div
      data-enso-card={variant}
      data-enso-accent={accent}
      className={cn(
        'relative flex w-full min-w-0 overflow-hidden transition-[background-color,border-color,box-shadow] duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none',
        CARD_VARIANT_CLASSES[variant],
        className
      )}
      {...props}
    >
      {accent && (
        <div aria-hidden className="flex w-3 shrink-0 justify-center py-2">
          <span
            className={cn(
              'h-full w-[2px] rounded-full transition-colors duration-200 ease-out motion-reduce:transition-none',
              ACCENT_RAIL_CLASSES[accent]
            )}
          />
        </div>
      )}
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

export function EnsoCardHeader({
  eyebrow,
  icon,
  title,
  badge,
  subtitle,
  actions,
  expandable = false,
  expanded = false,
  onToggle,
  hasRail = false,
  className,
}: {
  eyebrow?: ReactNode;
  icon?: ReactNode;
  title: ReactNode;
  badge?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  expandable?: boolean;
  expanded?: boolean;
  onToggle?: () => void;
  /** 卡片启用了左侧 accent rail 时自动加大左内边距 */
  hasRail?: boolean;
  className?: string;
}) {
  const titleBlock = (
    <div className="min-w-0 flex-1">
      {eyebrow && (
        <div className="mb-0.5 flex min-w-0 items-center gap-1.5 font-mono text-[10.5px] leading-none text-muted-foreground/80">
          {icon && <span className="shrink-0 text-muted-foreground">{icon}</span>}
          {eyebrow}
        </div>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {!eyebrow && icon && <span className="shrink-0 text-muted-foreground">{icon}</span>}
        <span className="min-w-0 truncate text-[13px] font-medium tracking-[-0.01em] text-foreground">
          {title}
        </span>
        {badge}
      </div>
      {subtitle && (
        <div className="mt-0.5 line-clamp-2 text-[12px] leading-relaxed text-muted-foreground/85">
          {subtitle}
        </div>
      )}
    </div>
  );

  return (
    <div
      className={cn(
        'flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2.5 pr-3',
        hasRail ? 'pl-1.5' : 'pl-3.5',
        className
      )}
    >
      {expandable && onToggle ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={onToggle}
          className="group flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <ChevronRight
            className={cn(
              'h-3.5 w-3.5 shrink-0 text-muted-foreground/75 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none group-hover:text-foreground',
              expanded && 'rotate-90 text-foreground'
            )}
          />
          {titleBlock}
        </button>
      ) : (
        titleBlock
      )}
      {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
    </div>
  );
}

export function EnsoCardBody({
  divider = true,
  flush = false,
  className,
  children,
}: {
  divider?: boolean;
  flush?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(divider && 'border-t border-border/50', !flush && 'px-3.5 py-2.5', className)}
    >
      {children}
    </div>
  );
}

export function EnsoCardFooter({
  status,
  actions,
  className,
}: {
  status?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex flex-wrap items-center justify-between gap-2 bg-muted/30 px-3.5 py-1.5 text-[11.5px]',
        className
      )}
    >
      <div className="min-w-0 text-muted-foreground">{status}</div>
      {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
    </div>
  );
}

export function EnsoIconButton({
  variant = 'ghost',
  className,
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'ghost' | 'outline' | 'primary';
}) {
  return (
    <button
      type="button"
      className={cn(
        'inline-flex h-7 items-center justify-center gap-1.5 rounded-lg px-2 text-[11.5px] font-medium transition-[background-color,color,border-color,opacity,transform] duration-150 ease-out active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 disabled:pointer-events-none disabled:opacity-50',
        variant === 'ghost' && 'text-muted-foreground hover:bg-muted/75 hover:text-foreground',
        variant === 'outline' &&
          'border border-border/70 bg-background/80 text-foreground hover:bg-muted/60',
        variant === 'primary' && 'bg-foreground px-2.5 text-background shadow-2xs hover:opacity-90',
        className
      )}
      {...props}
    >
      {children}
    </button>
  );
}

export function EnsoKbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        'inline-flex items-center rounded bg-background/15 px-1 py-px font-mono text-[10px] leading-none',
        className
      )}
    >
      {children}
    </kbd>
  );
}

/**
 * 轻量零卡顿展开/收起容器：
 * - 折叠初始态不挂载子节点（长聊天流零隐藏 DOM 开销）
 * - 展开/收起走 CSS Grid `0fr ↔ 1fr` + `opacity` + 微位移，60/120fps 无重排抖动
 * - 收起动画结束后自动卸载子节点，遵循 `prefers-reduced-motion`
 */
export function EnsoDisclosure({
  open,
  children,
  className,
  immediateUnmount = false,
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  open: boolean;
  children: ReactNode;
  className?: string;
  /** 收起时立即卸载子节点（如 image_view 懒加载图片卡片） */
  immediateUnmount?: boolean;
}) {
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
      if (typeof requestAnimationFrame === 'function') {
        let inner = 0;
        const outer = requestAnimationFrame(() => {
          inner = requestAnimationFrame(() => setVisible(true));
        });
        return () => {
          cancelAnimationFrame(outer);
          if (inner) cancelAnimationFrame(inner);
        };
      }
      setVisible(true);
      return undefined;
    }
    setVisible(false);
    const isTestOrReducedMotion =
      typeof window === 'undefined' ||
      import.meta.env?.MODE === 'test' ||
      (typeof navigator !== 'undefined' && /jsdom|happy-dom/i.test(navigator.userAgent)) ||
      (typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (immediateUnmount || isTestOrReducedMotion) {
      setMounted(false);
      return undefined;
    }
    const timer = globalThis.setTimeout(() => setMounted(false), 215);
    return () => globalThis.clearTimeout(timer);
  }, [open, immediateUnmount]);

  if (!mounted) return null;

  return (
    <div
      data-enso-disclosure={visible ? 'open' : 'closed'}
      className={cn(
        'grid min-h-0 transition-[grid-template-rows,opacity] motion-reduce:transition-none',
        visible
          ? 'grid-rows-[1fr] opacity-100 duration-[260ms] ease-[cubic-bezier(0.16,1,0.3,1)]'
          : 'grid-rows-[0fr] opacity-0 duration-[200ms] ease-[cubic-bezier(0.4,0,0.2,1)]',
        className
      )}
      {...props}
    >
      <div
        className={cn(
          'min-h-0 overflow-hidden origin-top transition-transform motion-reduce:transition-none',
          visible
            ? 'translate-y-0 scale-100 duration-[260ms] ease-[cubic-bezier(0.16,1,0.3,1)]'
            : '-translate-y-1.5 scale-[0.992] duration-[200ms] ease-[cubic-bezier(0.4,0,0.2,1)]'
        )}
      >
        {children}
      </div>
    </div>
  );
}
