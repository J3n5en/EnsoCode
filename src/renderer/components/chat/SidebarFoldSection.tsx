import { AnimatePresence, motion } from 'framer-motion';
import { ChevronRight } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { heightVariants } from '@/lib/motion';
import { cn } from '@/lib/utils';

/** 侧栏可整块折叠的分区；值是 localStorage 里的折叠记录键（'1' 折叠 / '0' 展开） */
const FOLD_KEYS = {
  scratch: 'enso-collapsed-scratch',
  pinned: 'enso-collapsed-pinned',
} as const;

export type FoldableSection = keyof typeof FOLD_KEYS;

export function useStoredSectionFold(section: FoldableSection) {
  const key = FOLD_KEYS[section];
  const [folded, setFolded] = useState(() => {
    try {
      return localStorage.getItem(key) === '1';
    } catch {
      return false;
    }
  });
  const persist = (next: boolean) => {
    try {
      localStorage.setItem(key, next ? '1' : '0');
    } catch {
      // 隐私模式或配额满时只保留本次内存状态
    }
  };
  const toggle = () => {
    setFolded((prev) => {
      persist(!prev);
      return !prev;
    });
  };
  const expand = () => {
    setFolded((prev) => {
      if (prev) persist(false);
      return false;
    });
  };
  return { folded, toggle, expand };
}

/** 可折叠分区：标题 + 箭头 + 计数（整行点按折叠），actions 悬停才显示；正文按高度动画收放 */
export function SidebarFoldSection({
  section,
  title,
  count,
  folded,
  onToggle,
  actions,
  children,
}: {
  section: FoldableSection;
  title: ReactNode;
  count: number;
  folded: boolean;
  onToggle: () => void;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <div
        data-enso="section-header"
        data-section={section}
        className="group flex items-center gap-1 pt-3.5 pr-1 pb-1 pl-2 text-[0.8214rem] font-medium text-subtle-foreground"
      >
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={!folded}
          className="flex min-w-0 flex-1 items-center gap-1 text-left transition-colors hover:text-foreground"
        >
          <span className="min-w-0 truncate">{title}</span>
          <ChevronRight
            data-enso="tree-chevron"
            data-expanded={!folded || undefined}
            className={cn(
              'size-3 shrink-0 text-subtle-foreground transition-[opacity,transform] duration-150',
              !folded ? 'rotate-90 opacity-70 group-hover:opacity-100' : 'opacity-100'
            )}
          />
          <span className="ml-auto shrink-0 font-normal text-[0.7857rem] tabular-nums">
            {count}
          </span>
        </button>
        {actions}
      </div>
      <AnimatePresence initial={false}>
        {!folded && (
          <motion.div
            key={`${section}-conversations`}
            initial="initial"
            animate="animate"
            exit="exit"
            variants={heightVariants}
            className="overflow-hidden"
          >
            {children}
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
