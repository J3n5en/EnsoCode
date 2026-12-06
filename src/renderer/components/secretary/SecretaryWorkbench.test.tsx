import type { SecretaryBoard, SecretaryCard } from '@shared/types/secretary';
import { parseHTML } from 'linkedom';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  board: null as unknown as SecretaryBoard,
  calls: [] as { name: string; args: unknown }[],
  /** mutateTodo 的第二个参数：这次操作落到哪个秘书 */
  targets: [] as unknown[],
  mutateResult: null as unknown,
  toasts: [] as { type: string; title?: string; description?: string }[],
  /** 「知道了」交给 Main 的结果；缺省成功 */
  dismiss: null as null | ((conversationId: string) => Promise<unknown>),
  /** 秘书状态重读：模拟 Main 回来的最新看板 */
  reload: null as null | (() => void),
  /** 通知订阅了秘书 store 的组件重渲染（模拟推送或重读落地） */
  notify: () => {},
  overview: [] as { secretaryId: string; name: string | null; board: SecretaryBoard }[],
  upstreamHealth: [] as {
    provider: string;
    providerName?: string;
    state: 'degraded' | 'probing';
    since: number;
    errorKind: 'transient' | 'quota';
    lastError: string;
    waitingCount: number;
    nextProbeAt?: number;
  }[],
}));

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params
        ? key.replace(/\{\{(\w+)\}\}/g, (_, token: string) => String(params[token] ?? ''))
        : `[${key}]`,
    locale: 'zh',
    tNode: (key: string, params?: Record<string, unknown>) => {
      const parts: unknown[] = [];
      const regex = /\{\{(\w+)\}\}/g;
      let last = 0;
      let m: RegExpExecArray | null = regex.exec(key);
      while (m) {
        if (m.index > last) parts.push(key.slice(last, m.index));
        parts.push(params?.[m[1]] ?? m[0]);
        last = m.index + m[0].length;
        m = regex.exec(key);
      }
      if (last < key.length) parts.push(key.slice(last));
      return parts;
    },
  }),
}));
vi.mock('@/components/ui/toast', () => ({
  addToast: (options: { type: string; title?: string; description?: string }) =>
    h.toasts.push(options),
}));
vi.mock('@/stores/settings', () => {
  const state = { projects: [{ id: 'p-sec', kind: 'secretary' }] };
  const useSettingsStore = (selector: (s: unknown) => unknown) => selector(state);
  useSettingsStore.getState = () => state;
  return { useSettingsStore };
});
vi.mock('@/stores/sessions', () => {
  const state = {
    activeId: 'sec',
    conversations: { sec: { projectId: 'p-sec' }, c1: { projectId: 'p1' } },
    selectConversation: (id: string) => h.calls.push({ name: 'selectConversation', args: id }),
    get upstreamHealth() {
      return h.upstreamHealth;
    },
  };
  const useSessionsStore = (selector: (s: Record<string, unknown>) => unknown) => selector(state);
  useSessionsStore.getState = () => state;
  useSessionsStore.subscribe = () => () => undefined;
  return { useSessionsStore };
});
vi.mock('@/stores/secretary', async () => {
  const { useEffect, useReducer } = await import('react');
  const listeners = new Set<() => void>();
  h.notify = () => {
    for (const listener of [...listeners]) listener();
  };
  const snapshot = () => ({
    secretary: { board: h.board },
    secretaries: [],
    states: {},
    focusedId: null,
  });
  const useSecretaryStore = (selector: (state: unknown) => unknown) => {
    const [, rerender] = useReducer((n: number) => n + 1, 0);
    useEffect(() => {
      listeners.add(rerender);
      return () => {
        listeners.delete(rerender);
      };
    }, []);
    return selector(snapshot());
  };
  useSecretaryStore.getState = () => ({
    ...snapshot(),
    reload: async (secretaryId?: string) => {
      h.calls.push({ name: 'reload', args: secretaryId });
      h.reload?.();
      h.notify();
    },
  });
  return { focusedSecretaryId: () => undefined, useSecretaryStore };
});

const { SecretaryWorkbench } = await import('./SecretaryWorkbench');
const { useSecretaryReturn } = await import('@/stores/secretaryReturn');

const NOW = new Date(2024, 4, 15, 15, 0).getTime();

const sessionCard = (
  over: Partial<Extract<SecretaryCard, { kind: 'session' }>> = {}
): SecretaryCard => ({
  kind: 'session',
  conversationId: 'c1',
  projectId: 'p1',
  projectName: 'enso-code',
  title: '写 hello.txt',
  state: 'error',
  startedAt: NOW - 60_000,
  stateSince: NOW - 60_000,
  secretaryConversationId: 'sec',
  ...over,
});

const board = (needsYou: SecretaryCard[]): SecretaryBoard => ({
  needsYou,
  running: [],
  todos: [],
  done: [],
});

let root: Root;
let container: HTMLElement;

async function render(node: ReactElement) {
  await act(async () => {
    root.render(node);
  });
}

const dismissButton = () => container.querySelector('[data-enso="secretary-dismiss-result"]');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  h.calls = [];
  h.targets = [];
  h.mutateResult = null;
  h.toasts = [];
  h.dismiss = null;
  h.reload = null;
  h.overview = [];
  h.upstreamHealth = [];
  useSecretaryReturn.setState({ back: null });
  h.board = board([]);
  (dom.window as unknown as Record<string, unknown>).electronAPI = {
    secretary: {
      list: async () => [],
      onListChanged: () => () => {},
      dismissResult: async (conversationId: string) => {
        h.calls.push({ name: 'dismissResult', args: conversationId });
        return h.dismiss ? h.dismiss(conversationId) : { ok: true };
      },
      dismissPending: async (pendingId: string) => {
        h.calls.push({ name: 'dismissPending', args: pendingId });
        return { ok: true };
      },
      mutateTodo: async (request: unknown, secretaryId?: string) => {
        h.calls.push({ name: 'mutateTodo', args: request });
        h.targets.push(secretaryId);
        return h.mutateResult ?? { ok: true, todoId: 't1' };
      },
      overview: async () => ({ ok: true, boards: h.overview }),
      onStateChanged: () => () => {},
    },
    agent: {
      abort: async (conversationId: string, options?: unknown) => {
        h.calls.push({ name: 'abort', args: [conversationId, options] });
      },
    },
  };
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('SecretaryWorkbench 结果卡', () => {
  it('失败结果的卡给「知道了」，点了交给 Main 清掉，且不展示冗长的 lastText 噪声', async () => {
    h.board = board([
      sessionCard({ result: 'failed', lastText: 'Error stack trace detail only for agent' }),
    ]);
    await render(<SecretaryWorkbench name="小安" />);
    expect(container.textContent).not.toContain('Error stack trace detail only for agent');
    const button = dismissButton();
    expect(button?.textContent).toBe('[Got it]');
    act(() => {
      (button as unknown as HTMLElement).click();
    });
    expect(h.calls).toContainEqual({ name: 'dismissResult', args: 'c1' });
  });

  it('实时审批的卡不给「知道了」，清了也不会消失', async () => {
    h.board = board([sessionCard({ state: 'waiting', result: 'needs-user' })]);
    await render(<SecretaryWorkbench name="小安" />);
    expect(container.querySelector('[data-enso="secretary-needs-you"]')).not.toBeNull();
    expect(dismissButton()).toBeNull();
    const cardEl = container.querySelector('[data-enso="secretary-card"]');
    expect(cardEl?.getAttribute('data-tone')).not.toBe('decision');
    expect(cardEl?.textContent).toContain('[Waiting for you]');
  });

  it('goal-complete 且带 needsUser 的卡：中性标签「完成 · 需要你」、summary 灰字、每条「需要你：」前缀，不显示正文噪声', async () => {
    const longNeed = '请确认是否在宿主发版后合并并上架插件 #62，并同步更新仓库发布说明';
    h.board = board([
      sessionCard({
        state: 'idle',
        result: 'goal-complete',
        lastText: '- | | PR 拆分方式 | 合并为 1 个 PR，内部按插件拆成 ...',
        summary: 'relay 已部署到 59dc0c231',
        needsUser: ['是否合并上架 #62', longNeed],
      }),
    ]);
    await render(<SecretaryWorkbench name="小安" />);
    const cardEl = container.querySelector('[data-enso="secretary-card"]');
    expect(cardEl).not.toBeNull();
    expect(cardEl?.getAttribute('data-tone')).toBe('decision');
    expect(cardEl?.className).not.toContain('border-warning');
    expect(cardEl?.textContent).toContain('[Done · needs you]');
    expect(cardEl?.textContent).not.toContain('[Goal complete]');
    expect(cardEl?.textContent).not.toContain('PR 拆分方式');
    expect(
      container.querySelector('[data-enso="secretary-card-needs-user-summary"]')?.textContent
    ).toBe('relay 已部署到 59dc0c231');
    const needItems = Array.from(
      container.querySelectorAll('[data-enso="secretary-card-needs-user-item"]')
    );
    expect(needItems.map((el) => el.textContent)).toEqual([
      'Needs you: 是否合并上架 #62',
      `Needs you: ${longNeed}`,
    ]);
    expect(needItems[1]?.getAttribute('title')).toBe(longNeed);
    const button = dismissButton();
    expect(button?.textContent).toBe('[Got it]');
    act(() => {
      (button as unknown as HTMLElement).click();
    });
    expect(h.calls).toContainEqual({ name: 'dismissResult', args: 'c1' });
  });

  it('「打开会话」跳过去后，目标会话给返回秘书', async () => {
    h.board = board([sessionCard({ result: 'failed' })]);
    await render(<SecretaryWorkbench name="小安" />);
    act(() => {
      (container.querySelector('[data-enso="secretary-card-open"]') as HTMLElement).click();
    });
    expect(h.calls).toContainEqual({ name: 'selectConversation', args: 'c1' });
    expect(useSecretaryReturn.getState().back).toEqual({ from: 'sec', to: 'c1' });
  });

  it('在跑的卡没有结果，不给「知道了」', async () => {
    h.board = board([sessionCard({ state: 'running' })]);
    await render(<SecretaryWorkbench name="小安" />);
    expect(dismissButton()).toBeNull();
  });

  it('工作台只保留需要你、进行中、待办三块，不再渲染计数卡、Triage、需求线程与动态时间线', async () => {
    h.board = {
      ...board([sessionCard({ result: 'failed' })]),
      running: [
        sessionCard({ conversationId: 'r1', title: '在跑一', state: 'running' }),
        sessionCard({ conversationId: 'r2', title: '在跑二', state: 'running' }),
      ],
      done: [
        sessionCard({
          conversationId: 'tr1',
          state: 'idle',
          result: 'goal-complete',
          triage: true,
          needsUser: ['删临时文件'],
        }),
      ],
      threads: [
        {
          id: 'dt-1',
          channel: 'telegram',
          chatId: '-100',
          messageId: '42',
          summary: '修登录',
          requesterIsOwner: true,
          sessionId: 'c1',
          sessionTitle: '写 hello.txt',
          status: 'open',
          milestones: [],
          createdAt: NOW - 1000,
          updatedAt: NOW - 1000,
        },
      ],
    };
    await render(<SecretaryWorkbench name="小安" />);
    const order = Array.from(
      container.querySelectorAll('[data-enso="secretary-workbench"] > [data-enso]')
    ).map((el) => el.getAttribute('data-enso'));
    expect(order).toEqual([
      'secretary-needs-you',
      'secretary-workbench-running',
      'secretary-todos',
    ]);
    expect(container.querySelector('[data-enso="secretary-stats"]')).toBeNull();
    expect(container.querySelector('[data-enso="secretary-triage"]')).toBeNull();
    expect(container.querySelector('[data-enso="secretary-threads"]')).toBeNull();
    expect(container.querySelector('[data-enso="secretary-feed"]')).toBeNull();
    const running = container.querySelector('[data-enso="secretary-workbench-running"]');
    expect(
      Array.from(running?.querySelectorAll('[data-enso="secretary-running-row"]') ?? []).map((el) =>
        el.getAttribute('data-conversation')
      )
    ).toEqual(['r1', 'r2']);
  });
});

describe('SecretaryWorkbench 等依赖的派发出问题', () => {
  const pendingCard = (): SecretaryCard => ({
    kind: 'pending',
    projectName: 'enso-code',
    pending: {
      id: 'pend-1',
      projectId: 'p1',
      secretaryConversationId: 'sec',
      createdAt: NOW - 60_000,
      updatedAt: NOW - 1000,
      status: 'failed',
      problem: 'dependency-failed',
      failedDependency: 'c1',
      after: ['c1'],
      draft: { projectId: 'p1', prompt: '接着改', worktree: false },
    },
  });
  const ignoreButton = () =>
    container.querySelector('[data-enso="secretary-dismiss-pending"]') as HTMLElement | null;

  it('给「忽略」，点了按派发 id 交给 Main 移除', async () => {
    h.board = board([pendingCard()]);
    await render(<SecretaryWorkbench name="小安" />);
    expect(ignoreButton()?.textContent).toBe('[Ignore]');
    act(() => ignoreButton()?.click());
    expect(h.calls).toContainEqual({ name: 'dismissPending', args: 'pend-1' });
    expect(h.calls.some((call) => call.name === 'dismissResult')).toBe(false);
  });

  it('没有会话可开：不给「打开会话」「停止」「知道了」', async () => {
    h.board = board([pendingCard()]);
    await render(<SecretaryWorkbench name="小安" />);
    expect(container.querySelector('[data-enso="secretary-card-open"]')).toBeNull();
    expect(dismissButton()).toBeNull();
    expect(container.textContent).not.toContain('[Stop]');
    expect(container.textContent).not.toContain('[Open session]');
  });

  it('和会话结果卡并排时，结果卡的「知道了」照旧', async () => {
    h.board = board([pendingCard(), sessionCard({ result: 'failed' })]);
    await render(<SecretaryWorkbench name="小安" />);
    act(() => (dismissButton() as unknown as HTMLElement).click());
    expect(h.calls).toContainEqual({ name: 'dismissResult', args: 'c1' });
    expect(ignoreButton()).not.toBeNull();
  });
});

describe('SecretaryWorkbench「知道了」不等推送', () => {
  const decisionCard = () =>
    sessionCard({ state: 'idle', result: 'goal-complete', needsUser: ['合并 #62'] });
  const cardShown = () => container.querySelector('[data-enso="secretary-card"]') !== null;
  const clickDismiss = async () => {
    await act(async () => {
      (dismissButton() as unknown as HTMLElement).click();
    });
  };

  it('点了立即从需要你移走，不等 Main 返回或推送', async () => {
    let settle: (value: unknown) => void = () => {};
    h.dismiss = () => new Promise((resolve) => (settle = resolve));
    h.board = board([decisionCard()]);
    await render(<SecretaryWorkbench name="小安" />);
    await clickDismiss();
    expect(cardShown()).toBe(false);
    await act(async () => settle({ ok: true }));
    expect(cardShown()).toBe(false);
    expect(h.toasts).toEqual([]);
  });

  it('推送没来：成功后主动重读这个秘书的状态，之后同一会话的新结果照常出现', async () => {
    h.board = board([decisionCard()]);
    h.reload = () => {
      h.board = board([]);
    };
    await render(<SecretaryWorkbench name="小安" secretaryId="s1" />);
    await clickDismiss();
    expect(h.calls).toContainEqual({ name: 'reload', args: 's1' });
    expect(cardShown()).toBe(false);
    h.board = board([decisionCard()]);
    await act(async () => h.notify());
    expect(cardShown()).toBe(true);
  });

  it('Main 拒绝：卡片回来并提示原因', async () => {
    h.dismiss = async () => ({ ok: false, error: 'not-dismissible' });
    h.board = board([decisionCard()]);
    await render(<SecretaryWorkbench name="小安" />);
    await clickDismiss();
    expect(cardShown()).toBe(true);
    expect(h.toasts).toEqual([
      expect.objectContaining({ type: 'error', description: 'not-dismissible' }),
    ]);
    expect(h.calls.some((call) => call.name === 'reload')).toBe(false);
  });

  it('调用抛错（链路断开等）：卡片回来并提示，不留未捕获异常', async () => {
    h.dismiss = async () => {
      throw new Error('remote-invoke-timeout');
    };
    h.board = board([decisionCard()]);
    await render(<SecretaryWorkbench name="小安" />);
    await clickDismiss();
    expect(cardShown()).toBe(true);
    expect(h.toasts).toEqual([
      expect.objectContaining({ type: 'error', description: 'Error: remote-invoke-timeout' }),
    ]);
  });
});

describe('SecretaryWorkbench 单一待办列表与去重', () => {
  it('已在「进行中」展示的派发待办不在待办里重复列出，未派发与出问题的待办合并在待办列表内', async () => {
    h.board = {
      needsYou: [],
      running: [
        sessionCard({
          conversationId: 'a61340f1',
          title: '监听事件按对象认领',
          state: 'running',
        }),
      ],
      todos: [
        {
          id: 't1',
          text: '监听事件按组认领',
          createdAt: 1,
          updatedAt: 2,
          conversationId: 'a61340f1',
          sessionTitle: '监听事件按对象认领',
          sessionState: 'running',
          phase: 'active',
        },
        {
          id: 't2',
          text: '未写入恢复清单的待办',
          createdAt: 1,
          updatedAt: 2,
          conversationId: 'c2',
          sessionTitle: '崩溃会话',
          sessionState: 'idle',
          problem: 'stopped',
          phase: 'problem',
        },
        {
          id: 't3',
          text: '记一条普通待办',
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      done: [],
    };
    await render(<SecretaryWorkbench name="小安" />);
    const todoRows = Array.from(container.querySelectorAll('[data-enso="secretary-todo"]'));
    expect(todoRows).toHaveLength(2);
    expect(todoRows[0]?.getAttribute('data-phase')).toBe('problem');
    expect(todoRows[0]?.querySelector('[data-enso="secretary-todo-problem"]')?.textContent).toBe(
      '[The session was stopped]'
    );
    expect(todoRows[1]?.textContent).toContain('记一条普通待办');
  });

  it('待办默认只显单行标题，带 detail 或旧多行文本点击原地展开详情', async () => {
    const longSingleLine =
      '这是一条历史遗留的非常长的单行待办文本用来确认未拆分详情时也会折叠为单行并可点击展开';
    h.board = {
      needsYou: [],
      running: [],
      todos: [
        {
          id: 't-detail',
          text: '重做秘书顶栏',
          detail: '去掉更多菜单，工具图标直接放第一行',
          createdAt: 1,
          updatedAt: 2,
        },
        {
          id: 't-legacy-multiline',
          text: '修看板排序\n第二行是旧格式里混写的详细要求',
          createdAt: 1,
          updatedAt: 2,
        },
        {
          id: 't-legacy-long',
          text: longSingleLine,
          createdAt: 1,
          updatedAt: 2,
        },
        {
          id: 't-short',
          text: '写周报',
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      done: [],
    };
    await render(<SecretaryWorkbench name="小安" />);
    const rows = Array.from(container.querySelectorAll('[data-enso="secretary-todo"]'));
    expect(rows).toHaveLength(4);
    // 默认折叠：detail 与旧多行剩余内容都不展示
    expect(container.querySelector('[data-enso="secretary-todo-detail"]')).toBeNull();
    expect(rows[0]?.textContent).toContain('重做秘书顶栏');
    expect(rows[0]?.textContent).not.toContain('去掉更多菜单');
    expect(rows[1]?.textContent).toContain('修看板排序');
    expect(rows[1]?.textContent).not.toContain('第二行是旧格式');
    // 短待办不需要展开按钮；长单行待办给展开按钮
    expect(rows[2]?.querySelector('[data-enso="secretary-todo-toggle"]')).not.toBeNull();
    expect(rows[3]?.querySelector('[data-enso="secretary-todo-toggle"]')).toBeNull();

    // 点击第一条展开 detail
    act(() => {
      (rows[0].querySelector('[data-enso="secretary-todo-toggle"]') as HTMLElement).click();
    });
    expect(rows[0].querySelector('[data-enso="secretary-todo-detail"]')?.textContent).toBe(
      '去掉更多菜单，工具图标直接放第一行'
    );
    // 点击第二条展开旧多行剩余部分
    act(() => {
      (rows[1].querySelector('[data-enso="secretary-todo-toggle"]') as HTMLElement).click();
    });
    expect(rows[1].querySelector('[data-enso="secretary-todo-detail"]')?.textContent).toBe(
      '第二行是旧格式里混写的详细要求'
    );
  });

  // 真实场景：中文输入法按回车确认候选词时 keydown 是 key=Enter、isComposing=true，不能当成保存
  it('编辑待办时输入法组字中按回车不保存，组字结束后回车才保存', async () => {
    h.board = {
      needsYou: [],
      running: [],
      todos: [{ id: 't1', text: '修看板排序', createdAt: 1, updatedAt: 2 }],
      done: [],
    };
    await render(<SecretaryWorkbench name="小安" />);
    act(() => {
      (container.querySelector('button[aria-label="[Edit]"]') as HTMLElement).click();
    });
    const press = (isComposing: boolean) =>
      act(() => {
        const input = container.querySelector('[data-enso="secretary-todo-edit-title"]');
        if (!input) throw new Error('Missing todo edit input');
        const event = new window.Event('keydown', { bubbles: true, cancelable: true });
        Object.defineProperties(event, {
          key: { value: 'Enter' },
          isComposing: { value: isComposing },
        });
        input.dispatchEvent(event);
      });
    press(true);
    expect(h.calls.filter((call) => call.name === 'mutateTodo')).toEqual([]);
    expect(container.querySelector('[data-enso="secretary-todo-editor"]')).not.toBeNull();
    press(false);
    expect(h.calls.filter((call) => call.name === 'mutateTodo')).toEqual([
      { name: 'mutateTodo', args: { action: 'update', todoId: 't1', text: '修看板排序' } },
    ]);
    expect(container.querySelector('[data-enso="secretary-todo-editor"]')).toBeNull();
  });
});

describe('SecretaryWorkbench 上游健康横幅', () => {
  it('有可读 providerName 时显示名字而不是运行时哈希 id，倒计时照显', async () => {
    h.upstreamHealth = [
      {
        provider: 'enso-d8cd1cfb1018-28077c58',
        providerName: 'xAI (Grok)',
        state: 'degraded',
        since: NOW - 60_000,
        errorKind: 'transient',
        lastError: '503 No available accounts',
        waitingCount: 2,
        nextProbeAt: NOW + 161_000,
      },
    ];
    h.board = { needsYou: [], running: [sessionCard()], todos: [], done: [] };
    await render(<SecretaryWorkbench name="小安" />);
    const banner = container.querySelector('[data-enso="secretary-upstream-health"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('xAI (Grok)');
    expect(banner?.textContent).not.toContain('enso-d8cd1cfb1018-28077c58');
  });

  it('条目找不到名字（供应商已删/换 key）时退回原 id', async () => {
    h.upstreamHealth = [
      {
        provider: 'enso-d8cd1cfb1018-28077c58',
        state: 'degraded',
        since: NOW - 60_000,
        errorKind: 'transient',
        lastError: '503',
        waitingCount: 1,
      },
    ];
    h.board = { needsYou: [], running: [sessionCard()], todos: [], done: [] };
    await render(<SecretaryWorkbench name="小安" />);
    const banner = container.querySelector('[data-enso="secretary-upstream-health"]');
    expect(banner?.textContent).toContain('enso-d8cd1cfb1018-28077c58');
  });
});

describe('SecretaryWorkbench 待办自主闭环（决定卡、清理条、条件行）', () => {
  it('waitingOn 待办以决定卡出现在「需要你」，强制升级带徽章，点选项触发 answer', async () => {
    h.board = board([
      {
        kind: 'todo',
        todo: {
          id: 'td-ask',
          text: '旧版日志兼容层还要留吗',
          createdAt: NOW - 10 * 86_400_000,
          updatedAt: NOW - 60_000,
          waitingOn: {
            question: '这条待办已推迟两次，请拍板继续还是取消？',
            options: ['直接取消', '安排现在做'],
            askedAt: NOW - 60_000,
            forced: 'defer-limit',
          },
        },
      },
    ]);
    await render(<SecretaryWorkbench name="小安" />);
    const card = container.querySelector('[data-enso="secretary-todo-decision"]');
    expect(card).not.toBeNull();
    expect(card?.getAttribute('data-forced')).toBe('defer-limit');
    expect(container.querySelector('[data-enso="secretary-todo-forced-badge"]')).not.toBeNull();

    const options = container.querySelectorAll('[data-enso="secretary-todo-answer-option"]');
    expect(options).toHaveLength(2);
    act(() => {
      (options[0] as unknown as HTMLElement).click();
    });
    expect(h.calls).toContainEqual({
      name: 'mutateTodo',
      args: { action: 'answer', todoId: 'td-ask', answer: '直接取消' },
    });

    const release = container.querySelector('[data-enso="secretary-todo-release-wait"]');
    act(() => {
      (release as unknown as HTMLElement).click();
    });
    expect(h.calls).toContainEqual({
      name: 'mutateTodo',
      args: { action: 'update', todoId: 'td-ask', waitingOn: null },
    });
  });

  it('有待处理待办时显示清理条，点「立即清理」调用 sweepNow；数量为 0 时隐藏', async () => {
    h.board = {
      needsYou: [],
      running: [],
      todos: [
        {
          id: 't1',
          text: '旧事项',
          createdAt: NOW - 9 * 86_400_000,
          updatedAt: NOW - 9 * 86_400_000,
          idleDays: 9,
        },
      ],
      done: [],
      sweepPendingCount: 2,
      nextSweepAt: NOW + 3_600_000,
    };
    await render(<SecretaryWorkbench name="小安" />);
    expect(container.querySelector('[data-enso="secretary-todo-hygiene"]')).not.toBeNull();
    expect(container.querySelector('[data-enso="secretary-todo-idle"]')).not.toBeNull();

    const sweepBtn = container.querySelector('[data-enso="secretary-todo-sweep-now"]');
    act(() => {
      (sweepBtn as unknown as HTMLElement).click();
    });
    expect(h.calls).toContainEqual({ name: 'mutateTodo', args: { action: 'sweepNow' } });

    h.board = {
      needsYou: [],
      running: [],
      todos: [{ id: 't2', text: '新事项', createdAt: NOW, updatedAt: NOW }],
      done: [],
      sweepPendingCount: 0,
    };
    await render(<SecretaryWorkbench name="小安" />);
    expect(container.querySelector('[data-enso="secretary-todo-hygiene"]')).toBeNull();
  });

  it('TodoRow 展示事件等待条件、已触发状态与最近一次清理记录', async () => {
    h.board = {
      needsYou: [],
      running: [],
      todos: [
        {
          id: 't-fired',
          text: '切生产开关',
          createdAt: NOW - 10_000,
          updatedAt: NOW - 1_000,
          firedAt: NOW - 1_000,
          firedText: 'PR #42 已合入',
        },
        {
          id: 't-wait',
          text: '跟进回归',
          createdAt: NOW - 10_000,
          updatedAt: NOW - 1_000,
          waitFor: {
            text: '等 PR #99 合入',
            since: NOW - 10_000,
            event: { kind: 'pr_merged', repo: 'a/b', pr: 99 },
          },
          lastTriage: {
            at: NOW - 3_600_000,
            by: 'secretary',
            outcome: 'defer',
            note: '等待 CI 与评审',
          },
        },
      ],
      done: [],
    };
    await render(<SecretaryWorkbench name="小安" />);
    const fired = container.querySelector('[data-enso="secretary-todo-fired"]');
    expect(fired?.textContent).toContain('PR #42 已合入');
    const wait = container.querySelector('[data-enso="secretary-todo-wait"]');
    expect(wait?.textContent).toContain('等 PR #99 合入');
    const triage = container.querySelector('[data-enso="secretary-todo-triage"]');
    expect(triage?.textContent).toContain('等待 CI 与评审');
  });
});

describe('SecretaryWorkbench 立刻巡检的结果反馈', () => {
  const sweepBoard = (): SecretaryBoard => ({
    needsYou: [],
    running: [],
    todos: [{ id: 't1', text: '旧事项', createdAt: NOW, updatedAt: NOW }],
    done: [],
    sweepPendingCount: 1,
  });
  const clickSweep = async () => {
    await act(async () => {
      (
        container.querySelector('[data-enso="secretary-todo-sweep-now"]') as unknown as HTMLElement
      ).click();
    });
  };

  it('Main 拒绝（秘书没在跑等）：弹错误提示带原因', async () => {
    h.board = sweepBoard();
    h.mutateResult = { ok: false, error: 'secretary-not-running' };
    await render(<SecretaryWorkbench name="小安" />);
    await clickSweep();
    expect(h.toasts).toEqual([
      expect.objectContaining({ type: 'error', description: 'secretary-not-running' }),
    ]);
  });

  it('没有需要巡检的：弹一条普通提示；真的触发了不弹', async () => {
    h.board = sweepBoard();
    h.mutateResult = { ok: true, todoId: '', triggered: false, count: 0 };
    await render(<SecretaryWorkbench name="小安" />);
    await clickSweep();
    expect(h.toasts).toEqual([expect.objectContaining({ type: 'info' })]);

    h.toasts = [];
    h.mutateResult = { ok: true, todoId: '', triggered: true, count: 2 };
    await clickSweep();
    expect(h.toasts).toEqual([]);
  });
});

describe('SecretaryWorkbench 总览模式按待办所属秘书操作', () => {
  it('决定卡与待办行的操作发给待办所属秘书，而不是当前秘书', async () => {
    h.board = board([]);
    h.overview = [
      { secretaryId: 's-a', name: 'A', board: board([]) },
      {
        secretaryId: 's-b',
        name: 'B',
        board: {
          needsYou: [
            {
              kind: 'todo',
              todo: {
                id: 'td-b',
                text: '要不要删旧接口',
                createdAt: NOW,
                updatedAt: NOW,
                waitingOn: { question: '删吗？', options: ['删'], askedAt: NOW },
              },
            },
          ],
          running: [],
          todos: [{ id: 't-b', text: 'B 的待办', createdAt: NOW, updatedAt: NOW }],
          done: [],
        },
      },
    ];
    await render(<SecretaryWorkbench name="小安" secretaryId="s-a" filterId="all" />);
    await act(async () => {
      (
        container.querySelector(
          '[data-enso="secretary-todo-answer-option"]'
        ) as unknown as HTMLElement
      ).click();
    });
    expect(h.calls.at(-1)).toEqual({
      name: 'mutateTodo',
      args: { action: 'answer', todoId: 'td-b', answer: '删' },
    });
    expect(h.targets.at(-1)).toBe('s-b');

    await act(async () => {
      (container.querySelector('button[aria-label="[Delete]"]') as unknown as HTMLElement).click();
    });
    expect(h.calls.at(-1)).toEqual({
      name: 'mutateTodo',
      args: { action: 'remove', todoId: 't-b' },
    });
    expect(h.targets.at(-1)).toBe('s-b');
  });
});

describe('SecretaryWorkbench 编辑待办的处理条件', () => {
  const openEditor = async () => {
    await render(<SecretaryWorkbench name="小安" />);
    act(() => {
      (container.querySelector('button[aria-label="[Edit]"]') as HTMLElement).click();
    });
  };
  const click = (selector: string) =>
    act(() => {
      (container.querySelector(selector) as HTMLElement).click();
    });
  const lastUpdate = () => h.calls.filter((call) => call.name === 'mutateTodo').at(-1)?.args;
  /**
   * 受控输入：本文件在 react-dom 加载后才挂 linkedom window，React 不监听 input 事件，
   * 直接调组件挂在节点上的 onChange。
   */
  const type = async (selector: string, value: string) => {
    await act(async () => {
      const input = container.querySelector(selector);
      if (!input) throw new Error(`missing ${selector}`);
      const propKey = Object.keys(input).find((name) => name.startsWith('__reactProps'));
      const props = propKey
        ? (
            input as unknown as Record<
              string,
              { onChange?: (event: { target: { value: string } }) => void }
            >
          )[propKey]
        : undefined;
      if (!props?.onChange) throw new Error(`no onChange on ${selector}`);
      props.onChange({ target: { value } });
    });
  };

  it('原有条件被「收起条件」后保存：显式清掉 dueAt 与 waitFor', async () => {
    h.board = {
      needsYou: [],
      running: [],
      todos: [
        {
          id: 't1',
          text: '发版后清白名单',
          createdAt: 1,
          updatedAt: 2,
          dueAt: NOW + 86_400_000,
          waitFor: {
            text: 'PR #9 合并后 · a/b',
            since: 1,
            event: { kind: 'pr_merged', repo: 'a/b', pr: 9 },
          },
        },
      ],
      done: [],
    };
    await openEditor();
    expect(container.querySelector('[data-enso="secretary-todo-when"]')).not.toBeNull();
    click('[data-enso="secretary-todo-edit-when-toggle"]');
    expect(container.querySelector('[data-enso="secretary-todo-when"]')).toBeNull();
    click('[data-enso="secretary-todo-edit-save"]');
    expect(lastUpdate()).toEqual({
      action: 'update',
      todoId: 't1',
      text: '发版后清白名单',
      dueAt: null,
      waitFor: null,
    });
  });

  it('原本没有条件：展开又收起，保存不带条件字段', async () => {
    h.board = {
      needsYou: [],
      running: [],
      todos: [{ id: 't1', text: '修看板排序', createdAt: 1, updatedAt: 2 }],
      done: [],
    };
    await openEditor();
    click('[data-enso="secretary-todo-edit-when-toggle"]');
    click('[data-enso="secretary-todo-preset-tomorrow"]');
    click('[data-enso="secretary-todo-edit-when-toggle"]');
    click('[data-enso="secretary-todo-edit-save"]');
    expect(lastUpdate()).toEqual({ action: 'update', todoId: 't1', text: '修看板排序' });
  });

  it('事件填得解析不了：行内报错、保存按钮禁用，不发请求', async () => {
    h.board = {
      needsYou: [],
      running: [],
      todos: [
        {
          id: 't1',
          text: '跟进回归',
          createdAt: 1,
          updatedAt: 2,
          waitFor: { text: 'x', since: 1, event: { kind: 'pr_merged', repo: 'a/b', pr: 9 } },
        },
      ],
      done: [],
    };
    await openEditor();
    await type('[data-enso="secretary-todo-event-target"]', '下周那个 PR');
    expect(container.querySelector('[data-enso="secretary-todo-when-error"]')).not.toBeNull();
    const save = container.querySelector(
      '[data-enso="secretary-todo-edit-save"]'
    ) as unknown as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    const before = h.calls.length;
    act(() => {
      const title = container.querySelector('[data-enso="secretary-todo-edit-title"]');
      const event = new window.Event('keydown', { bubbles: true, cancelable: true });
      Object.defineProperties(event, { key: { value: 'Enter' }, isComposing: { value: false } });
      title?.dispatchEvent(event);
    });
    expect(h.calls.length).toBe(before);
  });

  it('新建待办时事件解析不了：保存禁用，补上仓库后才能保存成事件', async () => {
    h.board = {
      needsYou: [],
      running: [],
      todos: [{ id: 't1', text: '已有', createdAt: 1, updatedAt: 2 }],
      done: [],
    };
    await render(<SecretaryWorkbench name="小安" />);
    click('[data-enso="secretary-todo-add"]');
    await type('[data-enso="secretary-todo-input"]', '合并后切开关');
    click('[data-enso="secretary-todo-composer-when-toggle"]');
    click('[data-enso="secretary-todo-when-event"]');
    await type('[data-enso="secretary-todo-event-target"]', '#42');
    const save = () =>
      container.querySelector(
        '[data-enso="secretary-todo-composer-save"]'
      ) as unknown as HTMLButtonElement;
    expect(container.querySelector('[data-enso="secretary-todo-when-error"]')).not.toBeNull();
    expect(save().disabled).toBe(true);
    await type('[data-enso="secretary-todo-event-repo"]', 'a/b');
    expect(container.querySelector('[data-enso="secretary-todo-when-error"]')).toBeNull();
    click('[data-enso="secretary-todo-composer-save"]');
    expect(lastUpdate()).toEqual({
      action: 'add',
      text: '合并后切开关',
      waitFor: {
        text: 'PR #42 合并后 · a/b',
        event: { kind: 'pr_merged', repo: 'a/b', pr: 42 },
        since: NOW,
      },
    });
  });
});
