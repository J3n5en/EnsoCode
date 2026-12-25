import { ipcMain } from '@platform';
import { type SpawnModelConfig, TITLE_SUMMARY_MAX_CANDIDATES } from '@shared/types/agent';
import { completeText, resolveModelSelection } from '../services/agentHost';
import { readStoredOauthCredentialKeys } from '../services/oauthProviders';
import { isMainRenderer } from '../services/renderers';
import { createSessionRecapService } from '../services/sessionRecap';
import { sessionRecapModelCandidates } from '../services/titleSummary';
import { readSettings } from './settings';

export const SESSION_RECAP_IPC_CHANNELS = {
  GENERATE: 'session-recap:generate',
  ABORT: 'session-recap:abort',
  DISMISS: 'session-recap:dismiss',
} as const;

function settingsState(): Record<string, unknown> | undefined {
  return (readSettings()?.['enso-settings'] as { state?: Record<string, unknown> } | undefined)
    ?.state;
}

function parseSessionId(request: unknown): string | null {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return null;
  const { sessionId } = request as { sessionId?: unknown };
  return typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
}

export function registerSessionRecapHandlers() {
  const service = createSessionRecapService({
    settingsState,
    resolveCandidates: async (state, sessionModel) => {
      let credentialKeys: ReadonlySet<string>;
      try {
        credentialKeys = await readStoredOauthCredentialKeys();
      } catch {
        return null;
      }
      const candidates: SpawnModelConfig[] = [];
      for (const candidate of sessionRecapModelCandidates(state, sessionModel)) {
        const resolved = resolveModelSelection(
          candidate.providerId,
          candidate.modelId,
          credentialKeys
        );
        if (resolved.ok && resolved.selection) {
          candidates.push(resolved.selection.config);
          if (candidates.length >= TITLE_SUMMARY_MAX_CANDIDATES) break;
        }
      }
      return candidates;
    },
    complete: (input) => completeText(input),
  });

  ipcMain.handle(SESSION_RECAP_IPC_CHANNELS.GENERATE, (event, request: unknown) => {
    if (!isMainRenderer(event.sender.id)) {
      return {
        ok: false,
        code: 'invalid-request',
        error: 'not authorized',
        displayOnly: true,
        persistedToTranscript: false,
      };
    }
    return service.generate(request);
  });

  ipcMain.handle(SESSION_RECAP_IPC_CHANNELS.ABORT, (event, request: unknown) => {
    if (!isMainRenderer(event.sender.id)) {
      return { ok: false, error: 'not authorized' };
    }
    const sessionId = parseSessionId(request);
    if (!sessionId) return { ok: false, error: 'invalid request' };
    return { ok: service.abort(sessionId) };
  });

  ipcMain.handle(SESSION_RECAP_IPC_CHANNELS.DISMISS, (event, request: unknown) => {
    if (!isMainRenderer(event.sender.id)) {
      return { ok: false, error: 'not authorized' };
    }
    const sessionId = parseSessionId(request);
    if (!sessionId) return { ok: false, error: 'invalid request' };
    return { ok: service.invalidate(sessionId) };
  });

  return service;
}
