import { createContext, type ReactNode, useContext, useEffect, useRef } from 'react';

/** 会话级「全部收起」当前可收起的展开项；只登记正在展开、能被收起的行 */
export class SessionCollapseStore {
  private nextId = 0;
  private readonly entries = new Map<number, () => void>();

  register(collapse: () => void): () => void {
    const id = ++this.nextId;
    this.entries.set(id, collapse);
    return () => {
      this.entries.delete(id);
    };
  }

  collapseAll(): void {
    for (const collapse of [...this.entries.values()]) collapse();
  }
}

const SessionCollapseContext = createContext<SessionCollapseStore | null>(null);

export function SessionCollapseProvider({
  store,
  children,
}: {
  store: SessionCollapseStore;
  children: ReactNode;
}) {
  return (
    <SessionCollapseContext.Provider value={store}>{children}</SessionCollapseContext.Provider>
  );
}

export function useSessionCollapse(): SessionCollapseStore | null {
  return useContext(SessionCollapseContext);
}

/** 展开且可收起时登记到会话级列表，收起或卸载时自动移除 */
export function useSessionCollapseTarget(active: boolean, collapse: () => void): void {
  const store = useContext(SessionCollapseContext);
  const collapseRef = useRef(collapse);
  collapseRef.current = collapse;
  useEffect(() => {
    if (!store || !active) return;
    return store.register(() => collapseRef.current());
  }, [store, active]);
}
