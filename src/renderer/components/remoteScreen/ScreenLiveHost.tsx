import { lazy, Suspense, useEffect } from 'react';
import {
  closeScreenLive,
  minimizeScreenLive,
  openScreenLive,
  syncRemoteScreenWindow,
  useRemoteScreenView,
} from '@/stores/remoteScreen';
import { RemoteScreenExternal } from './RemoteScreenExternal';

const ScreenLiveView = lazy(() =>
  import('./ScreenLiveView').then((m) => ({ default: m.ScreenLiveView }))
);

export function ScreenLiveHost() {
  const view = useRemoteScreenView();
  useEffect(() => syncRemoteScreenWindow(), []);
  if (view === 'closed') return null;
  // 独立窗口开着：主界面只放占位提示，绝不再跑一份画面
  if (view === 'external') return <RemoteScreenExternal />;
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
