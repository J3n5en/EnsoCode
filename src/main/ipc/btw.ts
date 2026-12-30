import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { app, ipcMain } from '@platform';
import {
  btwModelCandidates,
  parseBtwAbortRequest,
  parseBtwDisposeRequest,
  parseBtwPromptRequest,
  parseBtwSpawnRequest,
} from '@shared/btw';
import { type SpawnModelConfig, TITLE_SUMMARY_MAX_CANDIDATES } from '@shared/types/agent';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { setParentArtifactRef } from '../../agent/artifacts/store';
import { titleSummaryTimeoutMs } from '../../agent/titleSummary';
import {
  abortCompleteText,
  abortSession,
  completeText,
  isAgentWorkerReady,
  releaseParentSession,
  resolveModelSelection,
  spawnSession,
} from '../services/agentHost';
import { readStoredOauthCredentialKeys } from '../services/oauthProviders';
import { isMainRenderer } from '../services/renderers';
import { removeConversationSessionFiles } from '../services/sessionFileCleanup';
import {
  getSourceAuthorityRegistry,
  openPluginSession,
  resolveBtwResumeFile,
  resolveConversationWorkspace,
} from './agent';
import { agentSessionIndex } from './sessionIndex';
import { readSettings } from './settings';

function settingsState(): Record<string, unknown> | undefined {
  return (readSettings()?.['enso-settings'] as { state?: Record<string, unknown> } | undefined)
    ?.state;
}

function persistedConversationsFromSettings(): Record<string, Record<string, unknown>> {
  const raw = readSettings()?.['enso-conversations'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const state = (raw as { state?: unknown }).state;
  if (!state || typeof state !== 'object' || Array.isArray(state)) return {};
  const conversations = (state as { conversations?: unknown }).conversations;
  if (!conversations || typeof conversations !== 'object' || Array.isArray(conversations)) {
    return {};
  }
  const rows: Record<string, Record<string, unknown>> = {};
  for (const [id, entry] of Object.entries(conversations)) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      rows[id] = entry as Record<string, unknown>;
    }
  }
  return rows;
}

function resolveColdBtwSessionFile(
  sessionId: string,
  requestedSessionFile: string | undefined
): string | undefined {
  const rows = persistedConversationsFromSettings();
  const persistedRow = rows[sessionId];
  const persistedFile =
    persistedRow &&
    typeof persistedRow.btwParentId === 'string' &&
    typeof persistedRow.sessionFile === 'string'
      ? persistedRow.sessionFile
      : undefined;
  const candidate = persistedFile ?? requestedSessionFile;
  if (!candidate) return undefined;
  const verified = resolveBtwResumeFile(sessionId, candidate);
  if (!verified) return undefined;
  const resolved = path.resolve(verified);
  const claimedByOther = Object.entries(rows).some(([otherId, row]) => {
    if (otherId === sessionId || typeof row.sessionFile !== 'string') return false;
    return path.resolve(row.sessionFile) === resolved;
  });
  return claimedByOther ? undefined : verified;
}

export function registerBtwHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.BTW_PROMPT, async (event, request: unknown) => {
    if (!isMainRenderer(event.sender.id)) return { ok: false, error: 'not authorized' };
    const parsed = parseBtwPromptRequest(request);
    if (!parsed) return { ok: false, error: 'invalid request' };
    if (!isAgentWorkerReady()) return { ok: false, error: 'Agent worker is not running.' };
    let credentialKeys: ReadonlySet<string>;
    try {
      credentialKeys = await readStoredOauthCredentialKeys();
    } catch {
      return { ok: false, error: 'model credentials unavailable' };
    }
    const candidates: SpawnModelConfig[] = [];
    for (const candidate of btwModelCandidates(settingsState(), parsed.sessionModel)) {
      const resolved = resolveModelSelection(
        candidate.providerId,
        candidate.modelId,
        credentialKeys
      );
      if (resolved.ok && resolved.selection) candidates.push(resolved.selection.config);
      if (candidates.length >= TITLE_SUMMARY_MAX_CANDIDATES) break;
    }
    if (candidates.length === 0) return { ok: false, error: 'no usable model' };
    try {
      const text = await completeText({
        requestId: parsed.requestId,
        systemPrompt: parsed.systemPrompt,
        userText: parsed.userText,
        candidates,
        timeoutMs: titleSummaryTimeoutMs(1),
        stream: true,
        reasoning: parsed.reasoningEnabled ? (parsed.thinkingLevel ?? 'medium') : 'off',
      });
      return { ok: true, text };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: message,
        ...(message === 'aborted' ? { aborted: true } : {}),
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.BTW_ABORT, (event, request: unknown) => {
    if (!isMainRenderer(event.sender.id)) return { ok: false, error: 'not authorized' };
    const parsed = parseBtwAbortRequest(request);
    if (!parsed) return { ok: false, error: 'invalid request' };
    return abortCompleteText(parsed.requestId);
  });

  ipcMain.handle(IPC_CHANNELS.BTW_SPAWN, async (event, request: unknown) => {
    if (!isMainRenderer(event.sender.id)) return { ok: false, error: 'not authorized' };
    const parsed = parseBtwSpawnRequest(request);
    if (!parsed) return { ok: false, error: 'invalid request' };
    if (getSourceAuthorityRegistry()?.conversation(parsed.sessionId)) {
      return { ok: false, error: 'session id in use' };
    }
    const existing = agentSessionIndex.currentIdentity(parsed.sessionId);
    if (existing && 'parent' in existing) return { ok: false, error: 'session id in use' };
    const workspace = resolveConversationWorkspace(parsed.parentConversationId);
    if (!workspace) return { ok: false, error: 'parent conversation unavailable' };
    // 分叉源只允许是父会话本身：渲染层不能借 forkFrom 把别的会话的上下文灌进旁路
    if (parsed.forkFrom !== undefined && parsed.forkFrom !== parsed.parentConversationId) {
      return { ok: false, error: 'invalid request' };
    }
    const verifiedResumeFile = resolveBtwResumeFile(parsed.sessionId, parsed.resumeFile);
    if (verifiedResumeFile === null) {
      return { ok: false, error: 'invalid resume file' };
    }
    const identity =
      existing && !('parent' in existing)
        ? existing
        : { sessionId: parsed.sessionId, generation: randomUUID() };
    agentSessionIndex.prepareParent(identity);
    agentSessionIndex.linkBtw(parsed.sessionId, parsed.parentConversationId);
    let credentialKeys: ReadonlySet<string>;
    const spawnRequest = {
      sessionId: parsed.sessionId,
      providerId: parsed.providerId,
      modelId: parsed.modelId,
      cwd: workspace.cwd,
      ...(verifiedResumeFile ? { resumeFile: verifiedResumeFile } : {}),
      reasoningEnabled: parsed.reasoningEnabled,
      thinkingLevel: parsed.thinkingLevel,
      approvalMode: parsed.approvalMode ?? 'full',
      ...(parsed.presetId ? { presetId: parsed.presetId } : {}),
      ...(parsed.loadLocalSkills === undefined ? {} : { loadLocalSkills: parsed.loadLocalSkills }),
    };
    const pluginsOpened = openPluginSession(identity, spawnRequest, parsed.parentConversationId);
    try {
      credentialKeys = await readStoredOauthCredentialKeys();
    } catch {
      return { ok: false, error: 'model credentials unavailable' };
    }
    await pluginsOpened;
    const parentIdentity = agentSessionIndex.currentIdentity(parsed.parentConversationId);
    try {
      setParentArtifactRef(
        path.join(app.getPath('userData'), 'agent'),
        parsed.sessionId,
        parsed.parentConversationId
      );
    } catch {}
    const parentSessionFile =
      workspace.sessionFile ??
      (parentIdentity && !('parent' in parentIdentity)
        ? agentSessionIndex.sessionFile(parentIdentity)
        : undefined);
    // 支线提问默认真 fork 父会话并保持工具表与父会话一致（命中提示缓存，默认只读由提示词软护栏约束）
    const forkFrom = verifiedResumeFile
      ? undefined
      : (parsed.forkFrom ?? parsed.parentConversationId);
    return spawnSession(
      identity,
      spawnRequest,
      credentialKeys,
      workspace.remote,
      workspace.projectId,
      {
        ...(parsed.rolePrompt && !verifiedResumeFile ? { rolePrompt: parsed.rolePrompt } : {}),
        longCacheEligible: false,
        ...(forkFrom ? { forkFrom } : {}),
        ...(forkFrom && parentSessionFile ? { forkFromSessionFile: parentSessionFile } : {}),
      }
    );
  });

  ipcMain.handle(IPC_CHANNELS.BTW_DISPOSE, async (event, request: unknown) => {
    if (!isMainRenderer(event.sender.id)) return { ok: false, error: 'not authorized' };
    const parsed = parseBtwDisposeRequest(request);
    if (!parsed) return { ok: false, error: 'invalid request' };
    if (getSourceAuthorityRegistry()?.conversation(parsed.sessionId)) {
      return { ok: false, error: 'not a btw session' };
    }
    const identity = agentSessionIndex.currentIdentity(parsed.sessionId);
    if (identity && 'parent' in identity) return { ok: false, error: 'not a btw session' };
    const liveFile =
      identity && !('parent' in identity) ? agentSessionIndex.sessionFile(identity) : undefined;
    const file = liveFile ?? resolveColdBtwSessionFile(parsed.sessionId, parsed.sessionFile);
    if (identity && !('parent' in identity)) {
      abortSession(identity);
      await releaseParentSession(identity);
    }
    agentSessionIndex.unlinkBtw(parsed.sessionId);
    removeConversationSessionFiles({
      sessionDir: path.join(app.getPath('userData'), 'agent', 'sessions'),
      conversationId: parsed.sessionId,
      ...(file ? { sessionFile: file } : {}),
    });
    void import('../services/memoryHost')
      .then((m) => m.forgetMemorySession(parsed.sessionId))
      .catch(() => {});
    return { ok: true };
  });
}
