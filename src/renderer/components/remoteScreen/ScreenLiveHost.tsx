import { lazy, Suspense, useEffect } from 'react';
import {
  closeScreenLive,
  minimizeScreenLive,
  openScreenLive,
  syncRemoteScreenWindow,
  useRemoteScreenView,
} from '@/stores/remoteScreen';

const ScreenLiveView = lazy(() =>
  import('./ScreenLiveView').then((m) => ({ default: m.ScreenLiveView }))
);

export function ScreenLiveHost() {
  const view = useRemoteScreenView();
  useEffect(() => syncRemoteScreenWindow(), []);
  if (view === 'closed') return null;
  // 独立窗口开着：主界面什么都不铺，照常就是原来的 EnsoCode；状态只体现在入口的小标上
  if (view === 'external') return null;
  return (
    <Suspense fallback={null}>
      <ScreenLiveView
        minimized={view === 'pip'}
        onMinimize={minimizeScreenLive}
        onExpand={openScreenLive}
        onClose={closeScreenLive}
      />
    </Suspense>
  );
}
