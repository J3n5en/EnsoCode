import { lazy, Suspense } from 'react';
import {
  closeScreenLive,
  minimizeScreenLive,
  openScreenLive,
  useRemoteScreenView,
} from '@/stores/remoteScreen';

const ScreenLiveView = lazy(() =>
  import('./ScreenLiveView').then((m) => ({ default: m.ScreenLiveView }))
);

export function ScreenLiveHost() {
  const view = useRemoteScreenView();
  if (view === 'closed') return null;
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
