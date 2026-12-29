import { ipcMain } from '@platform';
import { type SpawnModelConfig, TITLE_SUMMARY_MAX_CANDIDATES } from '@shared/types/agent';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { completeText, resolveModelSelection } from '../services/agentHost';
import { createIntentPredictor } from '../services/intentPrediction';
import { readStoredOauthCredentialKeys } from '../services/oauthProviders';
import { isMainRenderer } from '../services/renderers';
import { intentPredictionModelCandidates } from '../services/titleSummary';
import { readSettings } from './settings';

function settingsState(): Record<string, unknown> | undefined {
  return (readSettings()?.['enso-settings'] as { state?: Record<string, unknown> } | undefined)
    ?.state;
}

export function registerIntentPredictionHandlers(): void {
  const predictor = createIntentPredictor({
    settingsState,
    resolveCandidates: async (state, sessionModel) => {
      let credentialKeys: ReadonlySet<string>;
      try {
        credentialKeys = await readStoredOauthCredentialKeys();
      } catch {
        return null;
      }
      const candidates: SpawnModelConfig[] = [];
      for (const candidate of intentPredictionModelCandidates(state, sessionModel)) {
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

  ipcMain.handle(IPC_CHANNELS.INTENT_PREDICT, (event, request: unknown) => {
    if (!isMainRenderer(event.sender.id)) {
      return { ok: false, code: 'disabled', error: 'not authorized' };
    }
    return predictor.predict(request);
  });

  ipcMain.handle(IPC_CHANNELS.INTENT_PREDICT_ABORT, (event, request: unknown) => {
    if (!isMainRenderer(event.sender.id)) {
      return { ok: false, error: 'not authorized' };
    }
    return predictor.abort(request);
  });
}
