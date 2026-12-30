import type {
  ArtifactApprovalStatus,
  ArtifactCommentThread,
  ArtifactSelection,
  ArtifactSnapshot,
  ArtifactWidthMode,
} from '@shared/artifacts';
import type { AttachedImage } from '@shared/types/agent';
import { create } from 'zustand';
import { insertComposerText, submitComposerPayload } from '@/components/chat/composerMentionBridge';

const EMPTY_SNAPSHOTS: ArtifactSnapshot[] = [];
const EMPTY_THREADS: ArtifactCommentThread[] = [];

export function artifactThreadKey(conversationId: string, relPath: string): string {
  return `${conversationId}::${relPath}`;
}

interface ArtifactsState {
  snapshotsByConversation: Record<string, ArtifactSnapshot[]>;
  threadsByKey: Record<string, ArtifactCommentThread[]>;
  selectedByConversation: Record<string, string | undefined>;
  setSelectedPath: (conversationId: string, relPath: string | undefined) => void;
  widthMode: ArtifactWidthMode;
  setWidthMode: (mode: ArtifactWidthMode) => void;
  loadSnapshots: (conversationId: string) => Promise<ArtifactSnapshot[]>;
  loadThreads: (conversationId: string, relPath: string) => Promise<ArtifactCommentThread[]>;
  createThread: (params: {
    conversationId: string;
    relPath: string;
    body: string;
    selection: ArtifactSelection;
  }) => Promise<ArtifactCommentThread | null>;
  replyThread: (params: {
    conversationId: string;
    relPath: string;
    threadId: string;
    body: string;
  }) => Promise<ArtifactCommentThread | null>;
  resolveThread: (params: {
    conversationId: string;
    relPath: string;
    threadId: string;
    resolved: boolean;
  }) => Promise<ArtifactCommentThread | null>;
  deleteThread: (params: {
    conversationId: string;
    relPath: string;
    threadId: string;
  }) => Promise<boolean>;
  submitReview: (params: {
    conversationId: string;
    relPath: string;
    approvalStatus?: ArtifactApprovalStatus;
    note?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  approveAndProceed: (params: {
    conversationId: string;
    relPath: string;
    note?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
}

let changeListenerBound = false;
const watchedCounts = new Map<string, number>();

function ensureChangeListener(): void {
  if (changeListenerBound) return;
  const api = window.electronAPI?.artifacts;
  if (!api?.onChanged) return;
  changeListenerBound = true;
  api.onChanged((event) => {
    useArtifactsStore.setState((state) => ({
      snapshotsByConversation: {
        ...state.snapshotsByConversation,
        [event.conversationId]: event.snapshots,
      },
    }));
  });
}

export function watchConversationArtifacts(conversationId: string): () => void {
  const api = window.electronAPI?.artifacts;
  if (!api || !conversationId) return () => {};
  ensureChangeListener();
  const prev = watchedCounts.get(conversationId) ?? 0;
  watchedCounts.set(conversationId, prev + 1);
  if (prev === 0) {
    void api.watch({ conversationId });
    void useArtifactsStore.getState().loadSnapshots(conversationId);
  }
  return () => {
    const cur = watchedCounts.get(conversationId) ?? 0;
    if (cur <= 1) {
      watchedCounts.delete(conversationId);
      void api.unwatch({ conversationId });
    } else {
      watchedCounts.set(conversationId, cur - 1);
    }
  };
}

function dispatchToConversation(
  prompt: string,
  rawImages?: Array<{ data: string; mimeType: string }>
): boolean {
  const images: AttachedImage[] = (rawImages ?? []).map((img, i) => ({
    id: `artifact-crop-${Date.now()}-${i}`,
    name: `region-${i + 1}.png`,
    data: img.data,
    mimeType: img.mimeType,
  }));
  if (submitComposerPayload({ text: prompt, images, mentions: [] })) return true;
  return insertComposerText(prompt);
}

export const useArtifactsStore = create<ArtifactsState>((set, get) => ({
  snapshotsByConversation: {},
  threadsByKey: {},
  selectedByConversation: {},
  widthMode: 'default',

  setSelectedPath: (conversationId, relPath) =>
    set((state) => ({
      selectedByConversation: { ...state.selectedByConversation, [conversationId]: relPath },
    })),

  setWidthMode: (widthMode) => set({ widthMode }),

  async loadSnapshots(conversationId) {
    const api = window.electronAPI?.artifacts;
    if (!api || !conversationId) return EMPTY_SNAPSHOTS;
    ensureChangeListener();
    const snapshots = await api.list({ conversationId });
    set((state) => ({
      snapshotsByConversation: {
        ...state.snapshotsByConversation,
        [conversationId]: snapshots,
      },
    }));
    return snapshots;
  },

  async loadThreads(conversationId, relPath) {
    const api = window.electronAPI?.artifacts;
    if (!api || !conversationId || !relPath) return EMPTY_THREADS;
    const threads = await api.listComments({ conversationId, relPath, includeResolved: true });
    const key = artifactThreadKey(conversationId, relPath);
    set((state) => ({
      threadsByKey: { ...state.threadsByKey, [key]: threads },
    }));
    return threads;
  },

  async createThread(params) {
    const api = window.electronAPI?.artifacts;
    if (!api) return null;
    const created = await api.createComment(params);
    if (created) {
      await get().loadThreads(params.conversationId, params.relPath);
      await get().loadSnapshots(params.conversationId);
    }
    return created;
  },

  async replyThread(params) {
    const api = window.electronAPI?.artifacts;
    if (!api) return null;
    const updated = await api.replyComment(params);
    if (updated) {
      await get().loadThreads(params.conversationId, params.relPath);
      await get().loadSnapshots(params.conversationId);
    }
    return updated;
  },

  async resolveThread(params) {
    const api = window.electronAPI?.artifacts;
    if (!api) return null;
    const updated = await api.resolveComment(params);
    if (updated) {
      await get().loadThreads(params.conversationId, params.relPath);
      await get().loadSnapshots(params.conversationId);
    }
    return updated;
  },

  async deleteThread(params) {
    const api = window.electronAPI?.artifacts;
    if (!api) return false;
    const ok = await api.deleteComment(params);
    if (ok) {
      await get().loadThreads(params.conversationId, params.relPath);
      await get().loadSnapshots(params.conversationId);
    }
    return ok;
  },

  async submitReview(params) {
    const api = window.electronAPI?.artifacts;
    if (!api) return { ok: false, error: 'Artifacts API unavailable' };
    const res = await api.submitReview(params);
    if (!res.ok) return { ok: false, error: res.error };
    const key = artifactThreadKey(params.conversationId, params.relPath);
    set((state) => ({
      snapshotsByConversation: {
        ...state.snapshotsByConversation,
        [params.conversationId]: res.snapshots,
      },
      threadsByKey: { ...state.threadsByKey, [key]: res.threads },
    }));
    dispatchToConversation(res.prompt, res.images);
    return { ok: true };
  },

  async approveAndProceed(params) {
    const api = window.electronAPI?.artifacts;
    if (!api) return { ok: false, error: 'Artifacts API unavailable' };
    const res = await api.proceed(params);
    if (!res.ok) return { ok: false, error: res.error };
    set((state) => ({
      snapshotsByConversation: {
        ...state.snapshotsByConversation,
        [params.conversationId]: res.snapshots,
      },
    }));
    dispatchToConversation(res.prompt);
    return { ok: true };
  },
}));

export { EMPTY_SNAPSHOTS, EMPTY_THREADS };
