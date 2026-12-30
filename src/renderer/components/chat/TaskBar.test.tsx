import type { BackgroundTaskInfo, SubagentActivity, SubagentInfo } from '@shared/types/agent';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { TaskStatusBadge } from './backgroundTaskUi';
import { AgentActivityView, TailView, TaskBar } from './TaskBar';

describe('TaskStatusBadge', () => {
  it('上一代收尾时被停掉的任务标「因重启中断」，不当成普通失败一样不显示', () => {
    const task: BackgroundTaskInfo = {
      taskId: 'task-58-x',
      command: 'gh pr checks 404 --watch',
      status: 'failed',
      tail: '',
      startedAt: 1,
      interrupted: 'restart',
    };
    expect(renderToStaticMarkup(createElement(TaskStatusBadge, { task, now: 2 }))).toContain(
      'Interrupted by restart'
    );
    expect(
      renderToStaticMarkup(
        createElement(TaskStatusBadge, { task: { ...task, interrupted: undefined }, now: 2 })
      )
    ).toBe('');
  });
});

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock('./Markdown', () => ({ Markdown: ({ text }: { text: string }) => text }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: { virtualModels: never[] }) => unknown) =>
    select({ virtualModels: [] }),
}));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: Object.assign(
    (select: (state: { pendingAgentOpen: null }) => unknown) => select({ pendingAgentOpen: null }),
    { setState: () => {}, getState: () => ({ pendingAgentOpen: null }) }
  ),
}));

const renderActivity = (activity: SubagentActivity): string =>
  renderToStaticMarkup(createElement(AgentActivityView, { activity }));

const task = (status: BackgroundTaskInfo['status']): BackgroundTaskInfo => ({
  taskId: 'task-1',
  command: 'pnpm dev',
  status,
  tail: '',
  startedAt: 0,
});

const agent = (status: SubagentInfo['status']): SubagentInfo => ({
  id: 'agent-1',
  description: 'scan repo',
  status,
  steps: 0,
  currentActivity: '',
  startedAt: 0,
});

const renderBar = (
  sessionId: string,
  tasks: BackgroundTaskInfo[],
  subagents: SubagentInfo[],
  readOnly?: boolean
) => renderToStaticMarkup(createElement(TaskBar, { sessionId, tasks, subagents, readOnly }));

describe('TaskBar', () => {
  it('首次出现即为终态的条目（重启后从快照/缓存恢复）不显示', () => {
    expect(renderBar('restored', [task('done')], [agent('failed')])).toBe('');
  });

  it('本次运行中见过 running 的条目结束后仍显示', () => {
    renderBar('live', [task('running')], [agent('running')]);
    const html = renderBar('live', [task('done')], [agent('done')]);
    expect(html).toContain('pnpm dev');
    expect(html).toContain('scan repo');
    expect(html).toContain('select-text');
  });

  it('只读时仍显示运行中的条目，但不给停止按钮', () => {
    const writable = renderBar('rw', [task('running')], [agent('running')]);
    expect(writable).toContain('Stop task');
    expect(writable).toContain('Stop subagent');
    const html = renderBar('ro', [task('running')], [agent('running')], true);
    expect(html).toContain('pnpm dev');
    expect(html).toContain('scan repo');
    expect(html).not.toContain('Stop task');
    expect(html).not.toContain('Stop subagent');
  });
});

describe('TailView', () => {
  const render = (tail: string, outputBytes?: number, running = true) =>
    renderToStaticMarkup(createElement(TailView, { tail, outputBytes, running }));

  it('有尾部就显示尾部', () => {
    expect(render('\u001b[32mready\u001b[0m\n', 6)).toContain('ready');
  });

  it('进程确实没写出内容、写过输出但面板还没拿到、还没拿到 worker 数据，三种文案不同', () => {
    const none = render('', 0);
    expect(none).toContain('(no output yet)');
    expect(none).toContain('buffer output');
    expect(render('', 0, false)).not.toContain('buffer output');
    expect(render('')).toContain('Loading…');
    expect(render('')).not.toContain('(no output yet)');
    const pending = render('', 2048);
    expect(pending).not.toContain('(no output yet)');
    expect(pending).toContain('Output written ({{size}}), not loaded yet');
  });
});

describe('AgentActivityView', () => {
  it('工具默认折叠，只在紧凑行显示名称、路径摘要和可访问状态', () => {
    const html = renderActivity({
      id: 'read-1',
      type: 'tool',
      toolName: 'read',
      argumentsText: '{\n  "path": "src/renderer/App.tsx",\n  "offset": 10\n}',
      outputText: 'FULL_RESULT_ONLY_WHEN_EXPANDED',
      status: 'done',
    });

    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="subagent-tool-read-1"');
    expect(html).toContain('aria-label="done"');
    expect(html).toContain('>read<');
    expect(html).toContain('src/renderer/App.tsx');
    expect(html).not.toContain('&quot;path&quot;');
    expect(html).not.toContain('FULL_RESULT_ONLY_WHEN_EXPANDED');
    expect(html).not.toContain('Arguments');
    expect(html).not.toContain('Result');
  });

  it('运行中的搜索工具显示 pattern 摘要和状态语义', () => {
    const html = renderActivity({
      id: 'grep-1',
      type: 'tool',
      toolName: 'grep',
      argumentsText: '{"path":"src","pattern":"AgentActivityView"}',
      status: 'running',
    });

    expect(html).toContain('AgentActivityView');
    expect(html).toContain('aria-label="running"');
    expect(html).toContain('title="AgentActivityView"');
  });

  it('MCP 工具折叠行只显示工具名，不带 mcp__server__ 前缀', () => {
    const html = renderActivity({
      id: 'mcp-1',
      type: 'tool',
      toolName: 'mcp__fast-context__fast_context_search',
      argumentsText: '{"query":"tool row"}',
      status: 'done',
    });

    expect(html).toContain('>fast_context_search<');
    expect(html).not.toContain('mcp__fast-context');
  });
});
