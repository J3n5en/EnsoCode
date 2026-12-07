// @vitest-environment jsdom
import type { WorkflowRunSnapshot } from '@shared/types/workflow';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// 不 mock ConfirmDialog：走真实的 base-ui AlertDialog，验证焦点、Esc 与条数文案
vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(params[k] ?? '')) : key,
    locale: 'en',
  }),
}));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: (select: (state: Record<string, unknown>) => unknown) =>
    select({ conversations: {}, activeId: null }),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: Record<string, unknown>) => unknown) =>
    select({ disabledWorkflowPresets: [], projects: [], projectGroups: [] }),
}));
vi.mock('@/stores/oauthCredentials', () => ({
  useOauthCredentialStore: { getState: () => ({ snapshot: null }) },
  oauthCredentialContext: () => ({}),
}));
vi.mock('@/stores/modelDirectory/useProviders', () => ({
  readMaterializedProviders: () => [],
}));
vi.mock('@/stores/appView', () => ({ openSettings: () => {} }));

const { WorkflowView } = await import('./WorkflowView');
const { useWorkflowRunsStore } = await import('@/stores/workflowRuns');

const CONVERSATION = 'conv-1';

function run(runId: string, status: WorkflowRunSnapshot['status']): WorkflowRunSnapshot {
  return { runId, name: `run ${runId}`, description: '', status, logs: [], members: [] };
}

const settle = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
const runIds = () =>
  (useWorkflowRunsStore.getState().byConversation[CONVERSATION] ?? []).map((item) => item.runId);
const buttonByText = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (node) => node.textContent?.trim() === text
  );

let root: Root;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as Record<string, unknown>).electronAPI = {
    assets: { listWorkflowPresets: vi.fn(async () => []) },
  };
  useWorkflowRunsStore.setState({
    byConversation: {
      [CONVERSATION]: [run('r1', 'completed'), run('r2', 'failed'), run('r3', 'running')],
    },
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<WorkflowView conversationId={CONVERSATION} />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  useWorkflowRunsStore.setState({ byConversation: {} });
});

it('真实确认框：焦点落在取消，Esc 关闭且不清空；再开确认只清已结束的', async () => {
  await act(async () => buttonByText('Clear finished runs')?.click());
  await settle(100);

  const dialog = document.querySelector('[role="alertdialog"]');
  expect(dialog?.textContent).toContain('Clear finished workflow runs?');
  expect(dialog?.textContent).toContain('This removes 2 finished runs');
  expect(document.activeElement?.textContent).toBe('Cancel');

  await act(async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
    );
  });
  await settle(300);
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(runIds()).toEqual(['r1', 'r2', 'r3']);

  await act(async () => buttonByText('Clear finished runs')?.click());
  await settle(100);
  await act(async () => buttonByText('Clear')?.click());
  await settle(300);
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(runIds()).toEqual(['r3']);
});
