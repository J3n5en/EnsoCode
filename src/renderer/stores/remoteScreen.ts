import { create } from 'zustand';

export type RemoteScreenViewState = 'closed' | 'expanded' | 'pip';

interface RemoteScreenStore {
  view: RemoteScreenViewState;
}

export const useRemoteScreenStore = create<RemoteScreenStore>(() => ({
  view: 'closed',
}));

export function openScreenLive(): void {
  useRemoteScreenStore.setState({ view: 'expanded' });
}

export function minimizeScreenLive(): void {
  useRemoteScreenStore.setState((state) => (state.view === 'closed' ? state : { view: 'pip' }));
}

export function closeScreenLive(): void {
  useRemoteScreenStore.setState({ view: 'closed' });
}

export function useRemoteScreenView(): RemoteScreenViewState {
  return useRemoteScreenStore((s) => s.view);
}
