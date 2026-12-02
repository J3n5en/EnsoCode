import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from 'react';

/** 思考块的手动展开态，记下落态时的「收起全部」代数 */
export interface ThinkingToggle {
  toggled: boolean | null;
  epoch: number;
}

/** 落态之后发生过「收起全部」（代数不同）时，手动展开态作废为收起 */
export function thinkingToggleAtEpoch(toggle: ThinkingToggle, epoch: number): boolean | null {
  return toggle.epoch === epoch ? toggle.toggled : false;
}

export interface ThinkingCollapse {
  epoch: number;
  collapseAll: () => void;
}

const ThinkingCollapseContext = createContext<ThinkingCollapse>({
  epoch: 0,
  collapseAll: () => {},
});

export function useThinkingCollapse(): ThinkingCollapse {
  return useContext(ThinkingCollapseContext);
}

/** 一条时间线内共享的「收起全部思考过程」代数；只影响思考块，不碰轮次、工具与 diff 折叠 */
export function ThinkingCollapseProvider({ children }: { children: ReactNode }) {
  const [epoch, setEpoch] = useState(0);
  const collapseAll = useCallback(() => setEpoch((n) => n + 1), []);
  const value = useMemo(() => ({ epoch, collapseAll }), [epoch, collapseAll]);
  return (
    <ThinkingCollapseContext.Provider value={value}>{children}</ThinkingCollapseContext.Provider>
  );
}
