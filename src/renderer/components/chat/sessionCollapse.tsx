import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useSyncExternalStore,
} from 'react';

/** 会话级「全部收起」当前可收起的展开项；只登记正在展开、能被收起的行 */
export class SessionCollapseStore {
  private nextId = 0;
  private readonly entries = new Map<number, () => void>();
  private readonly listeners = new Set<() => void>();
  private count = 0;

  register(collapse: () => void): () => void {
    const id = ++this.nextId;
    this.entries.set(id, collapse);
    this.syncCount();
    return () => {
      if (!this.entries.delete(id)) return;
      this.syncCount();
    };
  }

  collapseAll(): void {
    for (const collapse of [...this.entries.values()]) collapse();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getCount = (): number => this.count;

  private syncCount(): void {
    if (this.entries.size === this.count) return;
    this.count = this.entries.size;
    for (const listener of [...this.listeners]) listener();
  }
}

const SessionCollapseContext = createContext<SessionCollapseStore | null>(null);
const NOOP_SUBSCRIBE = () => () => {};
const ZERO = () => 0;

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

export function useSessionCollapseCount(): number {
  const store = useContext(SessionCollapseContext);
  return useSyncExternalStore(store?.subscribe ?? NOOP_SUBSCRIBE, store?.getCount ?? ZERO, ZERO);
}
