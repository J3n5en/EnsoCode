import { motion, useMotionTemplate, useMotionValue, useSpring } from 'framer-motion';
import * as React from 'react';
import { EnsoMark } from '@/components/chat/EnsoMark';
import { cn } from '@/lib/utils';

/** 极细胶片颗粒纹理 */
export function FilmGrainOverlay({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={cn(
        'pointer-events-none absolute inset-0 h-full w-full opacity-[0.03] mix-blend-overlay dark:opacity-[0.055]',
        className
      )}
    >
      <filter id="enso-yir-grain">
        <feTurbulence
          type="fractalNoise"
          baseFrequency="0.82"
          numOctaves="3"
          stitchTiles="stitch"
        />
      </filter>
      <rect width="100%" height="100%" filter="url(#enso-yir-grain)" />
    </svg>
  );
}

/** 缓慢呼吸漂移的环境流光球（按章节氛围变色） */
export function AmbientAurora({
  mood = 'default',
}: {
  mood?: 'default' | 'midnight' | 'warm' | 'celebrate';
}) {
  const orb1 =
    mood === 'midnight'
      ? 'rgba(251, 191, 36, 0.16)'
      : mood === 'celebrate'
        ? 'rgba(16, 185, 129, 0.16)'
        : 'color-mix(in oklch, var(--brand) 18%, transparent)';
  const orb2 =
    mood === 'midnight'
      ? 'rgba(129, 140, 248, 0.22)'
      : mood === 'warm'
        ? 'rgba(245, 158, 11, 0.14)'
        : 'color-mix(in oklch, var(--brand) 12%, transparent)';

  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
      <motion.div
        animate={{ x: [0, 36, -18, 0], y: [0, -24, 18, 0], scale: [1, 1.08, 0.96, 1] }}
        transition={{ duration: 16, repeat: Number.POSITIVE_INFINITY, ease: 'easeInOut' }}
        className="absolute -top-24 -right-24 h-80 w-80 rounded-full blur-3xl transition-colors duration-700"
        style={{ background: orb1 }}
      />
      <motion.div
        animate={{ x: [0, -32, 22, 0], y: [0, 26, -16, 0], scale: [1, 0.94, 1.08, 1] }}
        transition={{ duration: 20, repeat: Number.POSITIVE_INFINITY, ease: 'easeInOut' }}
        className="absolute -bottom-28 -left-24 h-80 w-80 rounded-full blur-3xl transition-colors duration-700"
        style={{ background: orb2 }}
      />
    </div>
  );
}

/** 跟手聚光灯舞台容器：鼠标移动时泛起极柔和的光斑 */
export function SpotlightStage({
  children,
  className,
  midnight = false,
}: {
  children: React.ReactNode;
  className?: string;
  midnight?: boolean;
}) {
  const x = useMotionValue(-400);
  const y = useMotionValue(-400);
  const sx = useSpring(x, { stiffness: 180, damping: 28 });
  const sy = useSpring(y, { stiffness: 180, damping: 28 });

  const spotColor = midnight
    ? 'rgba(251,191,36,0.11)'
    : 'color-mix(in oklch, var(--brand) 11%, transparent)';
  const background = useMotionTemplate`radial-gradient(360px circle at ${sx}px ${sy}px, ${spotColor}, transparent 72%)`;

  const handleMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    x.set(e.clientX - rect.left);
    y.set(e.clientY - rect.top);
  };

  return (
    <div
      onPointerMove={handleMove}
      onPointerLeave={() => {
        x.set(-400);
        y.set(-400);
      }}
      className={cn('relative flex min-h-0 flex-1 flex-col overflow-hidden', className)}
    >
      <motion.div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-0"
        style={{ background }}
      />
      {children}
    </div>
  );
}

/** 实体卡 3D 倾斜视差 + 可选镜面高光扫过（用于海报预览与收藏卡） */
export function TiltCard({
  children,
  className,
  maxTilt = 7,
  clip = true,
}: {
  children: React.ReactNode;
  className?: string;
  maxTilt?: number;
  clip?: boolean;
}) {
  const rotateX = useMotionValue(0);
  const rotateY = useMotionValue(0);
  const glareX = useMotionValue(50);
  const glareY = useMotionValue(50);
  const glareOpacity = useMotionValue(0);

  const sRx = useSpring(rotateX, { stiffness: 260, damping: 24 });
  const sRy = useSpring(rotateY, { stiffness: 260, damping: 24 });
  const sOpacity = useSpring(glareOpacity, { stiffness: 220, damping: 26 });
  const glareBg = useMotionTemplate`radial-gradient(280px circle at ${glareX}% ${glareY}%, rgba(255,255,255,0.22), transparent 65%)`;

  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = (e.clientX - rect.left) / rect.width;
    const py = (e.clientY - rect.top) / rect.height;
    rotateX.set((0.5 - py) * maxTilt * 2);
    rotateY.set((px - 0.5) * maxTilt * 2);
    glareX.set(px * 100);
    glareY.set(py * 100);
    glareOpacity.set(1);
  };

  const onLeave = () => {
    rotateX.set(0);
    rotateY.set(0);
    glareOpacity.set(0);
  };

  return (
    <div style={{ perspective: 960 }} className="inline-block">
      <motion.div
        onPointerMove={onMove}
        onPointerLeave={onLeave}
        style={{ rotateX: sRx, rotateY: sRy, transformStyle: 'preserve-3d' }}
        className={cn('relative', clip && 'overflow-hidden rounded-2xl', className)}
      >
        {children}
        {clip && (
          <motion.div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 rounded-2xl mix-blend-soft-light"
            style={{ background: glareBg, opacity: sOpacity }}
          />
        )}
      </motion.div>
    </div>
  );
}

/** 逐字流畅浮现文本（支持延迟启动、点击可瞬间展开全文、自动尊重减少动画设置） */
export function TypewriterText({
  text,
  speedMs = 24,
  delayMs = 0,
  interactive = true,
  cursorClassName,
  className,
}: {
  text: string;
  speedMs?: number;
  delayMs?: number;
  interactive?: boolean;
  cursorClassName?: string;
  className?: string;
}) {
  const [shown, setShown] = React.useState(0);
  const timersRef = React.useRef<{ delayId?: number; intervalId?: number }>({});

  const clearTimers = React.useCallback(() => {
    if (timersRef.current.delayId !== undefined) {
      window.clearTimeout(timersRef.current.delayId);
      timersRef.current.delayId = undefined;
    }
    if (timersRef.current.intervalId !== undefined) {
      window.clearInterval(timersRef.current.intervalId);
      timersRef.current.intervalId = undefined;
    }
  }, []);

  React.useEffect(() => {
    clearTimers();
    if (typeof window === 'undefined') {
      setShown(text.length);
      return;
    }
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
      setShown(text.length);
      return;
    }
    setShown(0);
    let idx = 0;
    const startTyping = () => {
      timersRef.current.delayId = undefined;
      timersRef.current.intervalId = window.setInterval(() => {
        idx += 1;
        setShown(idx);
        if (idx >= text.length) {
          clearTimers();
        }
      }, speedMs);
    };
    if (delayMs > 0) {
      timersRef.current.delayId = window.setTimeout(startTyping, delayMs);
    } else {
      startTyping();
    }
    return clearTimers;
  }, [text, speedMs, delayMs, clearTimers]);

  const finishNow = () => {
    clearTimers();
    setShown(text.length);
  };

  const done = shown >= text.length;
  if (done) {
    return <span className={className}>{text}</span>;
  }

  const cursor = (
    <span
      aria-hidden="true"
      className={cn(
        'ml-0.5 inline-block h-[1em] w-0.5 translate-y-[2px] animate-pulse bg-brand',
        cursorClassName
      )}
    />
  );

  if (!interactive) {
    return (
      <span className={className}>
        {text.slice(0, shown)}
        {cursor}
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={finishNow}
      className={cn(
        'inline cursor-pointer appearance-none border-0 bg-transparent p-0 text-left font-inherit text-inherit',
        className
      )}
    >
      {text.slice(0, shown)}
      {cursor}
    </button>
  );
}

/** 数字平滑滚入动效 */
export function CountUpNumber({
  value,
  durationMs = 820,
  format = (n) => Math.round(n).toLocaleString(),
  className,
}: {
  value: number;
  durationMs?: number;
  format?: (n: number) => string;
  className?: string;
}) {
  const [display, setDisplay] = React.useState(value);

  React.useEffect(() => {
    if (typeof window === 'undefined') {
      setDisplay(value);
      return;
    }
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced || value <= 0) {
      setDisplay(value);
      return;
    }
    let raf = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const p = Math.min(1, (now - start) / durationMs);
      const eased = 1 - (1 - p) ** 3;
      setDisplay(value * eased);
      if (p < 1) raf = window.requestAnimationFrame(tick);
      else setDisplay(value);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [value, durationMs]);

  return <span className={cn('tabular-nums', className)}>{format(display)}</span>;
}

/** Enso 同心圆弧光环（悬浮轻呼吸 + 可旋转外圈） */
export function EnsoHalo({ size = 84, spinning = false }: { size?: number; spinning?: boolean }) {
  return (
    <motion.div
      animate={{ y: [0, -3, 0] }}
      transition={{ duration: 4.5, repeat: Number.POSITIVE_INFINITY, ease: 'easeInOut' }}
      className="relative inline-flex items-center justify-center"
      style={{ width: size, height: size }}
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 100 100"
        className={cn(
          'absolute inset-0 h-full w-full text-brand/35',
          spinning && 'animate-[spin_20s_linear_infinite]'
        )}
      >
        <circle
          cx="50"
          cy="50"
          r="46"
          fill="none"
          stroke="currentColor"
          strokeWidth="0.8"
          strokeDasharray="3 5"
        />
        <circle
          cx="50"
          cy="50"
          r="36"
          fill="none"
          stroke="currentColor"
          strokeWidth="0.6"
          opacity="0.55"
        />
      </svg>
      <motion.div
        whileHover={{ scale: 1.07, rotate: 12 }}
        transition={{ type: 'spring', stiffness: 360, damping: 18 }}
        className="flex items-center justify-center rounded-full bg-brand/10 text-brand shadow-[0_0_32px_-6px_color-mix(in_oklch,var(--brand)_48%,transparent)] ring-1 ring-brand/25"
        style={{ width: Math.round(size * 0.56), height: Math.round(size * 0.56) }}
      >
        <EnsoMark className="h-1/2 w-1/2" />
      </motion.div>
    </motion.div>
  );
}

/** 杂志批注风 AI 旁白（自带逐字打字机与高度预占位防抖动） */
export function AiEditorialNote({
  text,
  midnight = false,
  delay = 0.24,
  speedMs = 22,
  typewriter = true,
  className,
}: {
  text: string;
  midnight?: boolean;
  delay?: number;
  speedMs?: number;
  typewriter?: boolean;
  className?: string;
}) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.42, delay, ease: [0.22, 1, 0.36, 1] }}
      className={cn(
        'mx-auto flex max-w-lg items-start gap-3.5 rounded-2xl px-4.5 py-3.5 text-left backdrop-blur-sm',
        midnight
          ? 'bg-white/[0.06] text-white/90 ring-1 ring-white/14'
          : 'bg-card/88 text-foreground/90 shadow-xs ring-1 ring-foreground/8',
        className
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full',
          midnight ? 'bg-white/12 text-amber-200' : 'bg-brand/12 text-brand'
        )}
      >
        <EnsoMark className="h-3.5 w-3.5" />
      </span>
      <p className="grid flex-1 text-[13px] leading-[1.68]">
        {typewriter ? (
          <>
            <span aria-hidden="true" className="invisible col-start-1 row-start-1 select-none">
              {text}
            </span>
            <span className="col-start-1 row-start-1">
              <TypewriterText
                text={text}
                speedMs={speedMs}
                delayMs={Math.round(delay * 1000) + 120}
                cursorClassName={midnight ? 'bg-amber-200' : undefined}
              />
            </span>
          </>
        ) : (
          text
        )}
      </p>
    </motion.div>
  );
}

const CONFETTI_PIECES = [
  { id: 'c1', x: -108, y: -64, rot: -55, color: 'var(--brand)' },
  { id: 'c2', x: -78, y: -88, rot: 35, color: '#f59e0b' },
  { id: 'c3', x: -42, y: -96, rot: -22, color: '#10b981' },
  { id: 'c4', x: -12, y: -104, rot: 48, color: '#ec4899' },
  { id: 'c5', x: 22, y: -102, rot: -40, color: 'var(--brand)' },
  { id: 'c6', x: 56, y: -90, rot: 28, color: '#f59e0b' },
  { id: 'c7', x: 92, y: -74, rot: -48, color: '#10b981' },
  { id: 'c8', x: 112, y: -44, rot: 60, color: '#ec4899' },
  { id: 'c9', x: -94, y: -22, rot: 72, color: '#10b981' },
  { id: 'c10', x: 98, y: -18, rot: -64, color: 'var(--brand)' },
  { id: 'c11', x: -56, y: -46, rot: 18, color: '#ec4899' },
  { id: 'c12', x: 60, y: -48, rot: -26, color: '#f59e0b' },
  { id: 'c13', x: -28, y: -62, rot: 44, color: 'var(--brand)' },
  { id: 'c14', x: 30, y: -66, rot: -34, color: '#10b981' },
];

/** 互动庆祝礼花粒子 */
export function ConfettiBurst() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute top-1/2 left-1/2 z-30 h-0 w-0 overflow-visible"
    >
      {CONFETTI_PIECES.map((p) => (
        <motion.span
          key={p.id}
          initial={{ x: 0, y: 0, scale: 0.3, opacity: 1, rotate: 0 }}
          animate={{ x: p.x, y: p.y, scale: 1.15, opacity: 0, rotate: p.rot }}
          transition={{ duration: 0.95, ease: [0.16, 1, 0.3, 1] }}
          className="absolute block h-2 w-2 rounded-[2px]"
          style={{ backgroundColor: p.color }}
        />
      ))}
    </div>
  );
}

/** 专属编码定律卡片的几何 SVG 徽章 */
export function QuirkEmblem({ variant }: { variant: 0 | 1 | 2 }) {
  if (variant === 0) {
    return (
      <svg aria-hidden="true" viewBox="0 0 36 36" className="h-9 w-9 text-brand">
        <circle
          cx="18"
          cy="18"
          r="15"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.2"
          opacity="0.3"
        />
        <path
          d="M18 7 L26 18 L18 29 L10 18 Z"
          fill="currentColor"
          fillOpacity="0.14"
          stroke="currentColor"
          strokeWidth="1.5"
        />
        <circle cx="18" cy="18" r="3" fill="currentColor" />
      </svg>
    );
  }
  if (variant === 1) {
    return (
      <svg aria-hidden="true" viewBox="0 0 36 36" className="h-9 w-9 text-amber-500">
        <rect
          x="6"
          y="6"
          width="24"
          height="24"
          rx="6"
          fill="currentColor"
          fillOpacity="0.12"
          stroke="currentColor"
          strokeWidth="1.4"
        />
        <path
          d="M12 18 H24 M18 12 V24"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" viewBox="0 0 36 36" className="h-9 w-9 text-emerald-500">
      <circle
        cx="18"
        cy="18"
        r="13"
        fill="currentColor"
        fillOpacity="0.12"
        stroke="currentColor"
        strokeWidth="1.4"
      />
      <path
        d="M12.5 18.5 L16.2 22.2 L24 14.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
