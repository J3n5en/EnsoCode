// 会话流式刷新验收：真实 renderer 里挂真实 MessageTimeline + buildTimeline/patchStreamingTimeline，
// 驱动思考流式、工具行、思考收起/展开、轮次切换，逐帧采样 DOM 几何。
//
// 用法：
//   ENSO_USER_DATA_DIR=/tmp/enso-flicker ENSO_CDP_PORT=9333 pnpm dev
//   ENSO_CDP_PORT=9333 node scripts/verify-chat-streaming-flicker.mjs
//   只看数据不跑断言（记录修改前基线）：VERIFY_REPORT_ONLY=1 ENSO_CDP_PORT=9333 node scripts/verify-chat-streaming-flicker.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const TOLERANCE = 2;

async function inPage() {
  if (document.visibilityState !== 'visible') {
    throw new Error(
      'Bring the dev Electron window to the foreground before running this layout test.'
    );
  }
  const resources = performance.getEntriesByType('resource').map((entry) => entry.name);
  const { default: React } = await import(resources.find((url) => url.includes('/react.js?')));
  const { default: ReactDOM } = await import(
    resources.find((url) => url.includes('/react-dom_client.js?'))
  );
  const { MessageTimeline } = await import('/components/chat/MessageTimeline.tsx');
  const { buildTimeline, patchStreamingTimeline } = await import('/stores/sessions/timeline.ts');
  const settings = window.__stores.settings;

  const round = (n) => Math.round(n * 10) / 10;
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const frames = async (n) => {
    for (let i = 0; i < n; i++) await frame();
  };

  const SETTING_OVERRIDES = {
    compactReadOnlyTools: true,
    expandLiveReasoning: true,
    autoCollapseTurns: false,
    collapseCompletedActivity: true,
    collapseLiveActivity: false,
    expandLiveEdits: true,
    autoExpandImageViews: true,
    liveActivityFoldDelaySec: 5,
  };
  const savedSettings = {};
  for (const key of Object.keys(SETTING_OVERRIDES)) {
    savedSettings[key] = settings.getState()[key];
  }
  settings.setState(SETTING_OVERRIDES);

  const probe = {
    step: 'boot',
    live: false,
    host: null,
    frame: 0,
    nextId: 1,
    ids: new WeakMap(),
    samples: [],
    events: [],
    raf: 0,
  };
  const elemId = (el) => {
    let id = probe.ids.get(el);
    if (!id) {
      id = probe.nextId++;
      probe.ids.set(el, id);
    }
    return id;
  };

  const TARGETS = [
    ['thinking', '[data-enso="thinking"]'],
    ['thinking-head', '[data-enso="thinking"] > button'],
    ['tool-row', '[data-enso="tool-row"]'],
    ['tool-head', '[data-enso="tool-row"] button'],
    ['tool-details', '[data-slot="tool-details"]'],
    ['user', '[data-enso="message-user"]'],
  ];

  const sample = () => {
    const scroller = probe.host?.querySelector('[data-virtuoso-scroller]');
    if (!scroller) {
      probe.samples.push({
        f: probe.frame++,
        t: Math.round(performance.now()),
        step: probe.step,
        noScroller: true,
      });
      return;
    }
    const view = scroller.getBoundingClientRect();
    const rows = [...scroller.querySelectorAll('[data-nav-key]')].map((el) => {
      const r = el.getBoundingClientRect();
      const user = el.querySelector('[data-enso="message-user"]');
      const assistant = el.querySelector('[data-enso="message-assistant"]');
      const thinking = el.querySelector('[data-enso="thinking"]');
      const toolRow = el.querySelector('[data-enso="tool-row"]');
      let kind = 'other';
      if (user) kind = 'user';
      else if (assistant) kind = 'text';
      else if (thinking) kind = 'thinking';
      else if (toolRow) kind = 'tool';
      return {
        key: el.getAttribute('data-nav-key'),
        id: elemId(el),
        kind,
        top: round(r.top - view.top),
        bottom: round(r.bottom - view.top),
        h: round(r.height),
      };
    });
    const targets = [];
    for (const [name, selector] of TARGETS) {
      for (const el of scroller.querySelectorAll(selector)) {
        const r = el.getBoundingClientRect();
        const row = el.closest('[data-nav-key]');
        targets.push({
          name,
          id: elemId(el),
          key: row?.getAttribute('data-nav-key') ?? null,
          top: round(r.top - view.top),
          bottom: round(r.bottom - view.top),
          h: round(r.height),
          tl: (el.textContent ?? '').length,
        });
      }
    }
    probe.samples.push({
      f: probe.frame++,
      t: Math.round(performance.now()),
      step: probe.step,
      st: round(scroller.scrollTop),
      sh: scroller.scrollHeight,
      ch: scroller.clientHeight,
      gap: round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight),
      rows,
      targets,
    });
  };
  const sampler = () => {
    if (!probe.live) return;
    sample();
    probe.raf = requestAnimationFrame(sampler);
  };
  const startSampling = () => {
    probe.samples = [];
    probe.events = [];
    probe.frame = 0;
    probe.live = true;
    probe.raf = requestAnimationFrame(sampler);
  };
  const stopSampling = () => {
    probe.live = false;
    cancelAnimationFrame(probe.raf);
  };
  const mark = (step, extra = {}) => {
    probe.step = step;
    probe.events.push({ t: Math.round(performance.now()), step, ...extra });
  };

  const paragraph = (label, count) =>
    Array.from(
      { length: count },
      (_, i) => `${label} 第 ${i + 1} 行：这是一段用于占据时间线高度的正文内容。`
    ).join('\n\n');
  const thinkText = (label, lines) =>
    Array.from({ length: lines }, (_, i) => `${label} 思考第 ${i + 1} 步，继续推导问题。`).join(
      '\n'
    );

  const historyMessages = (turns = 4) => {
    const base = Date.now() - 60000;
    const messages = [];
    for (let i = 0; i < turns; i++) {
      messages.push({
        role: 'user',
        entryId: `h-u-${i}`,
        timestamp: base + i * 4000,
        content: [{ type: 'text', text: `历史问题 ${i + 1}` }],
      });
      messages.push({
        role: 'assistant',
        model: 'sim-model',
        timestamp: base + i * 4000 + 1500,
        stopReason: 'stop',
        timing: { stepStartMs: base + i * 4000 + 100, completedMs: base + i * 4000 + 1400 },
        content: [
          { type: 'thinking', text: thinkText(`历史 ${i + 1}`, 3) },
          { type: 'text', text: paragraph(`历史回答 ${i + 1}`, 4) },
        ],
      });
    }
    return messages;
  };

  function createController() {
    return {
      host: null,
      root: null,
      convId: null,
      timelineRef: { current: null },
      store: null,
      getMessages() {
        return this.store.messages;
      },
      set(fields) {
        this.store.set(fields);
      },
      setMessages(messages, extra = {}) {
        this.store.set({ messages, ...extra });
      },
      setLastAssistant(assistant) {
        const messages = this.getMessages();
        this.setMessages([...messages.slice(0, -1), assistant]);
      },
      async mount(convId, messages, running = false) {
        this.convId = convId;
        const listeners = new Set();
        const store = {
          version: 0,
          messages,
          running,
          toolOutputs: {},
          toolStartedAt: {},
          toolEnded: {},
          toolTodos: {},
          runStartedAt: undefined,
          lastOutputAt: undefined,
          subscribe: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          set: (fields) => {
            Object.assign(store, fields, { version: store.version + 1 });
            for (const listener of [...listeners]) listener();
          },
        };
        this.store = store;
        this.host = document.createElement('div');
        this.host.style.cssText =
          'position:fixed;top:0;left:0;z-index:2147483647;width:900px;height:720px;display:flex;flex-direction:column;background:var(--background,#fff);color:var(--foreground,#111);contain:layout paint';
        document.body.append(this.host);
        probe.host = this.host;
        this.root = ReactDOM.createRoot(this.host);
        const timelineRef = this.timelineRef;
        function ProbeTimeline() {
          const version = React.useSyncExternalStore(
            store.subscribe,
            () => store.version,
            () => store.version
          );
          const cache = React.useRef({ items: [] });
          const items = React.useMemo(() => {
            const patched = patchStreamingTimeline(
              cache.current.items,
              store.messages,
              store.running,
              0
            );
            const next =
              patched ??
              buildTimeline(store.messages, store.running, [], undefined, {
                toolOutputs: store.toolOutputs,
                toolStartedAt: store.toolStartedAt,
                toolEnded: store.toolEnded,
                toolTodos: store.toolTodos,
                historyBaseIndex: 0,
              });
            cache.current.items = next;
            return next;
          }, [version]);
          return React.createElement(MessageTimeline, {
            ref: timelineRef,
            items,
            busy: store.running,
            running: store.running,
            runStartedAt: store.runStartedAt,
            lastOutputAt: store.lastOutputAt,
            emptyTitle: 'probe',
            conversationId: convId,
            rememberScroll: false,
            virtualize: true,
          });
        }
        this.root.render(React.createElement(ProbeTimeline));
        for (let i = 0; i < 120; i++) {
          await frame();
          if (this.host.querySelector('[data-virtuoso-scroller] [data-nav-key]')) break;
        }
        await frames(60);
      },
      async unmount() {
        const root = this.root;
        if (root) await root.unmount();
        this.host?.remove();
        if (probe.host === this.host) probe.host = null;
      },
    };
  }

  const results = {};

  // A: 思考过程从空占位到流式展开，再到正文开始收起
  async function scenarioThinkingStream() {
    const c = createController();
    await c.mount(`verify-thinking-${Date.now()}`, historyMessages(4), false);
    try {
      const T = Date.now();
      startSampling();
      mark('A1:user-sent');
      c.setMessages(
        [
          ...c.getMessages(),
          {
            role: 'user',
            entryId: 'u-new',
            timestamp: T,
            content: [{ type: 'text', text: '请分析这个问题' }],
          },
        ],
        { running: true, runStartedAt: T, lastOutputAt: T }
      );
      await frames(4);
      mark('A2:assistant-empty-thinking');
      const baseAssistant = {
        role: 'assistant',
        model: 'sim-model',
        timestamp: T + 10,
        stopReason: 'pending',
        timing: { stepStartMs: T + 10 },
        content: [{ type: 'thinking', text: '' }],
      };
      c.setMessages([...c.getMessages(), baseAssistant]);
      await frames(6);

      mark('A3:thinking-stream');
      const thinkLines = Array.from(
        { length: 12 },
        (_, i) => `流式思考第 ${i + 1} 步，正在分析问题细节。`
      );
      let thinkingText = '';
      for (let i = 0; i < thinkLines.length; i++) {
        thinkingText += (i > 0 ? '\n' : '') + thinkLines[i];
        c.setLastAssistant({
          ...baseAssistant,
          timing: { stepStartMs: T + 10, firstTokenMs: T + 30 + i * 20 },
          content: [{ type: 'thinking', text: thinkingText }],
        });
        await frames(2);
      }
      mark('A4:text-first-token');
      c.setLastAssistant({
        ...baseAssistant,
        timing: { stepStartMs: T + 10, firstTokenMs: T + 30 },
        content: [
          { type: 'thinking', text: thinkingText },
          { type: 'text', text: '好的，' },
        ],
      });
      await frames(6);
      mark('A4b:text-stream');
      let textText = '好的，';
      for (let i = 0; i < 8; i++) {
        textText += `\n\n回答第 ${i + 1} 段，给出具体结论。`;
        c.setLastAssistant({
          ...baseAssistant,
          timing: { stepStartMs: T + 10, firstTokenMs: T + 30 },
          content: [
            { type: 'thinking', text: thinkingText },
            { type: 'text', text: textText },
          ],
        });
        await frames(2);
      }
      mark('A5:done');
      c.setLastAssistant({
        ...baseAssistant,
        stopReason: 'stop',
        timing: { stepStartMs: T + 10, firstTokenMs: T + 30, completedMs: Date.now() },
        content: [
          { type: 'thinking', text: thinkingText },
          { type: 'text', text: textText },
        ],
      });
      c.set({ running: false });
      await frames(24);
      stopSampling();
      return { samples: probe.samples, events: probe.events };
    } finally {
      stopSampling();
      await c.unmount();
    }
  }

  // B: 工具行出现、运行中→完成、展开详情、随后正文开始
  async function scenarioTool() {
    const c = createController();
    await c.mount(`verify-tool-${Date.now()}`, historyMessages(4), false);
    try {
      const T = Date.now();
      startSampling();
      mark('B1:user-sent');
      c.setMessages(
        [
          ...c.getMessages(),
          {
            role: 'user',
            entryId: 'u-tool',
            timestamp: T,
            content: [{ type: 'text', text: '读一下 README 并总结' }],
          },
        ],
        { running: true, runStartedAt: T, lastOutputAt: T }
      );
      await frames(4);
      mark('B1b:thinking-stream');
      const think = thinkText('工具前', 6);
      const assistant1 = {
        role: 'assistant',
        model: 'sim-model',
        timestamp: T + 10,
        stopReason: 'pending',
        timing: { stepStartMs: T + 10 },
        content: [{ type: 'thinking', text: think }],
      };
      c.setMessages([...c.getMessages(), assistant1]);
      await frames(8);
      mark('B2:tool-call-running');
      c.setLastAssistant({
        ...assistant1,
        stopReason: 'toolUse',
        timing: { stepStartMs: T + 10, completedMs: T + 500 },
        content: [
          { type: 'thinking', text: think },
          { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'README.md' } },
        ],
      });
      c.set({ toolStartedAt: { c1: T + 600 }, toolOutputs: {} });
      await frames(12);
      mark('B3:tool-output-stream');
      let output = '';
      for (let i = 0; i < 6; i++) {
        output += `README 第 ${i + 1} 行输出\n`;
        c.set({ toolOutputs: { c1: output } });
        await frames(2);
      }
      mark('B4:tool-expand-click');
      {
        const rows = [...c.host.querySelectorAll('[data-nav-key]')];
        const toolRow = rows.at(-1)?.querySelector('[data-enso="tool-row"] button');
        if (!toolRow) throw new Error('B4: no tool row button');
        toolRow.click();
      }
      await frames(16);
      c.set({ toolOutputs: { c1: `${output}更多输出...\n` } });
      await frames(6);
      mark('B5:tool-complete');
      c.setMessages([
        ...c.getMessages(),
        {
          role: 'toolResult',
          toolCallId: 'c1',
          toolName: 'read',
          isError: false,
          toolDurationMs: 1250,
          content: [{ type: 'text', text: `${output}更多输出...\n` }],
        },
      ]);
      await frames(16);
      mark('B6:answer-text-starts');
      const assistant2 = {
        role: 'assistant',
        model: 'sim-model',
        timestamp: T + 3000,
        stopReason: 'pending',
        timing: { stepStartMs: T + 2000 },
        content: [{ type: 'text', text: '读完了，' }],
      };
      c.setMessages([...c.getMessages(), assistant2]);
      await frames(16);
      mark('B7:done');
      c.setLastAssistant({
        ...assistant2,
        stopReason: 'stop',
        timing: { stepStartMs: T + 2000, completedMs: Date.now() },
        content: [{ type: 'text', text: '读完了，第 1 段总结。' }],
      });
      c.set({ running: false });
      await frames(20);
      stopSampling();
      return { samples: probe.samples, events: probe.events };
    } finally {
      stopSampling();
      await c.unmount();
    }
  }

  // C: 思考行头展开/收起 + 收起全部（底部贴底位置）
  async function scenarioThinkingHeader() {
    const c = createController();
    const base = Date.now() - 60000;
    const messages = [];
    for (let turn = 0; turn < 4; turn++) {
      messages.push({
        role: 'user',
        entryId: `c-u-${turn}`,
        timestamp: base + turn * 1000,
        content: [{ type: 'text', text: `思考场景问题 ${turn}` }],
      });
      messages.push({
        role: 'assistant',
        model: 'sim-model',
        timestamp: base + turn * 1000 + 500,
        stopReason: 'stop',
        timing: { stepStartMs: base + turn * 1000 + 100, completedMs: base + turn * 1000 + 450 },
        content: [
          { type: 'thinking', text: thinkText(`普通思考 ${turn}`, 10) },
          { type: 'text', text: paragraph(`思考场景回答 ${turn}`, 5) },
        ],
      });
    }
    await c.mount(`verify-thinking-header-${Date.now()}`, messages, false);
    try {
      await frames(40);
      startSampling();
      mark('C0:at-bottom');
      await frames(4);
      const pickVisibleThinkingKey = () => {
        const s = probe.host.querySelector('[data-virtuoso-scroller]');
        const view = s.getBoundingClientRect();
        const rows = [...s.querySelectorAll('[data-enso="thinking"]')].filter((el) => {
          const r = el.getBoundingClientRect();
          const row = el.closest('[data-nav-key]');
          const rr = row?.getBoundingClientRect();
          return rr && rr.top >= view.top && rr.bottom <= view.bottom && r.top > view.top;
        });
        return rows.at(-1)?.closest('[data-nav-key]')?.getAttribute('data-nav-key') ?? null;
      };
      const headOf = (key) =>
        probe.host.querySelector(`[data-nav-key="${key}"] [data-enso="thinking"] > button`);
      mark('C1:expand-header');
      const thinkingKey = pickVisibleThinkingKey();
      probe.events[probe.events.length - 1].key = thinkingKey;
      const head1 = thinkingKey ? headOf(thinkingKey) : null;
      if (!head1) throw new Error('C1: no visible thinking head');
      head1.click();
      await frames(16);
      mark('C2:collapse-header');
      const head2 = thinkingKey ? headOf(thinkingKey) : null;
      if (!head2) throw new Error('C2: no visible thinking head after expand');
      head2.click();
      await frames(16);
      mark('C3:expand-header-again');
      const head3 = thinkingKey ? headOf(thinkingKey) : null;
      if (!head3) throw new Error('C3: no visible thinking head');
      head3.click();
      await frames(16);
      mark('C4:collapse-all');
      const collapseAll = probe.host.querySelector('[data-enso="thinking-collapse-all"]');
      if (!collapseAll) throw new Error('C4: no collapse-all button');
      collapseAll.click();
      await frames(20);
      stopSampling();
      return { samples: probe.samples, events: probe.events };
    } finally {
      stopSampling();
      await c.unmount();
    }
  }

  // D: 一轮结束 → 下一轮开始（默认设置）
  async function scenarioTurnTransition() {
    const c = createController();
    await c.mount(`verify-turn-${Date.now()}`, historyMessages(4), false);
    try {
      const T = Date.now();
      startSampling();
      mark('D1:next-turn-user-sent');
      c.setMessages(
        [
          ...c.getMessages(),
          {
            role: 'user',
            entryId: 'u-next-1',
            timestamp: T,
            content: [{ type: 'text', text: '下一轮问题' }],
          },
        ],
        { running: true, runStartedAt: T, lastOutputAt: T }
      );
      await frames(8);
      mark('D2:answer-stream');
      const baseAssistant = {
        role: 'assistant',
        model: 'sim-model',
        timestamp: T + 10,
        stopReason: 'pending',
        timing: { stepStartMs: T + 10 },
        content: [{ type: 'thinking', text: thinkText('新轮', 6) }],
      };
      c.setMessages([...c.getMessages(), baseAssistant]);
      await frames(10);
      mark('D3:answer-text-stream');
      let answer = '新轮回答';
      for (let i = 0; i < 5; i++) {
        answer += `\n\n新轮回答第 ${i + 1} 段。`;
        c.setLastAssistant({
          ...baseAssistant,
          content: [
            { type: 'thinking', text: thinkText('新轮', 6) },
            { type: 'text', text: answer },
          ],
        });
        await frames(2);
      }
      mark('D4:turn-end');
      c.setLastAssistant({
        ...baseAssistant,
        stopReason: 'stop',
        timing: { stepStartMs: T + 10, firstTokenMs: T + 40, completedMs: Date.now() },
        content: [
          { type: 'thinking', text: thinkText('新轮', 6) },
          { type: 'text', text: answer },
        ],
      });
      c.set({ running: false });
      await frames(20);
      mark('D5:next-turn-begins');
      c.setMessages(
        [
          ...c.getMessages(),
          {
            role: 'user',
            entryId: 'u-next-2',
            timestamp: Date.now(),
            content: [{ type: 'text', text: '再下一轮问题' }],
          },
        ],
        { running: true, lastOutputAt: Date.now() }
      );
      await frames(20);
      stopSampling();
      return { samples: probe.samples, events: probe.events };
    } finally {
      stopSampling();
      await c.unmount();
    }
  }

  // E: 展开已收起的旧长轮次（CollapsedTurnBar Expand，贴底）
  async function scenarioTurnExpand() {
    settings.setState({ autoCollapseTurns: true });
    const c = createController();
    const base = Date.now() - 60000;
    const messages = [
      ...Array.from({ length: 12 }, (_, i) => [
        {
          role: 'user',
          entryId: `e-u-${i}`,
          timestamp: base + i * 1000,
          content: [{ type: 'text', text: `历史问题 ${i}` }],
        },
        {
          role: 'assistant',
          model: 'sim-model',
          timestamp: base + i * 1000 + 500,
          stopReason: 'stop',
          timing: { stepStartMs: base + i * 1000 + 100, completedMs: base + i * 1000 + 450 },
          content: [{ type: 'text', text: paragraph(`历史回答 ${i}`, i === 10 ? 24 : 2) }],
        },
      ]).flat(),
      {
        role: 'user',
        entryId: 'e-u-last',
        timestamp: base + 20000,
        content: [{ type: 'text', text: '最后问题' }],
      },
      {
        role: 'assistant',
        model: 'sim-model',
        timestamp: base + 20500,
        stopReason: 'stop',
        timing: { stepStartMs: base + 20100, completedMs: base + 20450 },
        content: [{ type: 'text', text: paragraph('最后回答', 3) }],
      },
    ];
    await c.mount(`verify-turn-expand-${Date.now()}`, messages, false);
    try {
      const getScroller = () => probe.host.querySelector('[data-virtuoso-scroller]');
      await frames(30);
      startSampling();
      mark('E0:at-bottom');
      await frames(6);
      const scroller = getScroller();
      const view = scroller.getBoundingClientRect();
      const expand = [...probe.host.querySelectorAll('[data-enso="message-user"] button')].find(
        (b) => {
          const row = b.closest('[data-nav-key]');
          const rowRect = row?.getBoundingClientRect();
          return (
            rowRect !== undefined &&
            rowRect.top >= view.top &&
            rowRect.bottom <= view.bottom &&
            /Expand|展开/.test(b.getAttribute('title') ?? b.textContent ?? '')
          );
        }
      );
      if (!expand) throw new Error('E1: no visible expand button');
      mark('E1:click-expand-collapsed-turn', {
        key: expand.closest('[data-nav-key]')?.getAttribute('data-nav-key') ?? null,
      });
      expand.click();
      await frames(24);
      stopSampling();
      return { samples: probe.samples, events: probe.events };
    } finally {
      stopSampling();
      settings.setState({ autoCollapseTurns: false });
      await c.unmount();
    }
  }

  try {
    for (const [name, run] of [
      ['A', scenarioThinkingStream],
      ['B', scenarioTool],
      ['C', scenarioThinkingHeader],
      ['D', scenarioTurnTransition],
      ['E', scenarioTurnExpand],
    ]) {
      try {
        results[name] = await run();
      } catch (error) {
        results[name] = {
          error: error instanceof Error ? `${error.message}\n${error.stack}` : String(error),
        };
      }
    }
  } finally {
    settings.setState(savedSettings);
  }
  return results;
}

const reportOnly = process.env.VERIFY_REPORT_ONLY === '1';
const output = execFileSync(
  process.execPath,
  ['.agents/skills/enso-cdp/scripts/cdp.mjs', 'eval', `(${inPage.toString()})()`],
  {
    encoding: 'utf8',
    timeout: 180_000,
    env: { ...process.env, ENSO_CDP_PORT: process.env.ENSO_CDP_PORT || '9333' },
  }
);
const result = JSON.parse(output);
const outPath = process.env.VERIFY_OUT || '/tmp/chat-streaming-flicker-report.json';
writeFileSync(outPath, JSON.stringify(result, null, 2));

for (const [name, run] of Object.entries(result)) {
  if (run.error) {
    console.log(`\n=== ${name} ERROR ===\n${run.error}`);
  }
}
if (Object.values(result).some((run) => run.error)) {
  throw new Error('scenario failed; see report');
}

function lastBefore(samples, step) {
  return [...samples].reverse().find((sample) => !sample.noScroller && sample.step === step);
}
function targetAt(sample, name, key = null) {
  if (!sample) return null;
  const found = sample.targets.filter((t) => t.name === name && (key === null || t.key === key));
  return found.at(-1) ?? null;
}
function rowAt(sample, key) {
  return sample?.rows.find((row) => row.key === key) ?? null;
}
function checkStable(label, before, run, steps, key, rowKey = null) {
  const b = targetAt(before, key, rowKey);
  assert.ok(b, `${label}: missing ${key} before click`);
  const sts = new Set();
  const tops = new Set();
  for (const sample of run.samples) {
    if (sample.noScroller || !steps.includes(sample.step)) continue;
    const a = targetAt(sample, key, rowKey);
    assert.ok(a, `${label} [${sample.step}]: missing ${key}`);
    sts.add(sample.st);
    tops.add(a.top);
    if (!reportOnly) {
      assert.ok(
        Math.abs(sample.st - before.st) <= TOLERANCE,
        `${label} [${sample.step}]: scrollTop ${before.st} -> ${sample.st}`
      );
      assert.ok(
        Math.abs(a.top - b.top) <= TOLERANCE,
        `${label} [${sample.step}]: ${key} moved ${b.top} -> ${a.top}`
      );
    }
  }
  console.log(
    `${label}: scrollTop ${before.st} -> [${[...sts].join(', ')}], ${key} 视口位置 ${b.top} -> [${[...tops].join(', ')}]`
  );
}

// A: 思考流式阶段新行出现后不重挂、底部内容保持可见
{
  const run = result.A;
  const thinkingSamples = run.samples.filter(
    (sample) => !sample.noScroller && targetAt(sample, 'thinking', '9-0')
  );
  assert.ok(thinkingSamples.length > 2, 'A: thinking row never rendered');
  const ids = new Set(thinkingSamples.map((sample) => targetAt(sample, 'thinking', '9-0').id));
  console.log(`\nA 思考流式: thinking 9-0 节点 id=${[...ids].join(',')}`);
  if (!reportOnly) {
    assert.equal(ids.size, 1, 'A: thinking row remounted during streaming');
    for (const sample of run.samples) {
      if (sample.noScroller) continue;
      // 首帧样本在 rAF 里早于 Virtuoso 的贴底滚动落地，忽略启动瞬态
      if (sample.f < 4) continue;
      const maxBottom = Math.max(...sample.rows.map((row) => row.bottom), -1e9);
      assert.ok(maxBottom <= sample.ch + 4, `A: content clipped at ${sample.step}`);
    }
  }
}

// B: 工具展开点击不滚动、不挪动被点行
{
  const run = result.B;
  const before = lastBefore(run.samples, 'B3:tool-output-stream');
  checkStable(
    'B 工具展开',
    before,
    run,
    ['B4:tool-expand-click', 'B5:tool-complete', 'B6:answer-text-starts', 'B7:done'],
    'tool-head'
  );
  const details = targetAt(lastBefore(run.samples, 'B4:tool-expand-click'), 'tool-details');
  console.log(`B 工具详情展开后高度: ${details?.h ?? 'missing'}`);
  if (!reportOnly) assert.ok(details && details.h > 10, 'B: tool details did not expand');
}

// C: 思考行头展开/收起与收起全部都不应滚动或挪动行头
{
  const run = result.C;
  const start = lastBefore(run.samples, 'C0:at-bottom');
  const thinkingKey = run.events.find((event) => event.step === 'C1:expand-header')?.key;
  assert.ok(thinkingKey, 'C: no clicked thinking key recorded');
  checkStable(
    'C 思考行头/收起全部',
    start,
    run,
    ['C1:expand-header', 'C2:collapse-header', 'C3:expand-header-again', 'C4:collapse-all'],
    'thinking-head',
    thinkingKey
  );
  const history = run.samples.filter((sample) => !sample.noScroller).map((sample) => sample.st);
  console.log(`C scrollTop 轨迹: ${history.join(',')}`);
}

// D: 轮次切换记录（默认设置）
{
  const run = result.D;
  const steps = run.events.map((event) => event.step);
  const gaps = run.samples
    .filter((sample) => !sample.noScroller && sample.gap > 40)
    .map((sample) => `${sample.step}:${sample.gap}`);
  console.log(`\nD 轮次切换事件: ${steps.join(' → ')}`);
  console.log(`D 大间隙帧: ${gaps.length ? gaps.join(', ') : '无'}`);
}

// E: 展开已收起轮次保持被点行原位
{
  const run = result.E;
  const before = lastBefore(run.samples, 'E0:at-bottom');
  const clickedKey = run.events.find(
    (event) => event.step === 'E1:click-expand-collapsed-turn'
  )?.key;
  const clicked = clickedKey ? rowAt(before, clickedKey) : null;
  assert.ok(clicked, 'E: no visible collapsed turn row');
  const b = rowAt(before, clickedKey);
  const sts = new Set();
  const tops = new Set();
  for (const sample of run.samples) {
    if (sample.noScroller || sample.step !== 'E1:click-expand-collapsed-turn') continue;
    const a = rowAt(sample, clickedKey);
    assert.ok(a, `E: row ${clickedKey} disappeared after expand`);
    sts.add(sample.st);
    tops.add(a.top);
    if (!reportOnly) {
      assert.ok(
        Math.abs(sample.st - before.st) <= TOLERANCE,
        `E: scrollTop jumped ${before.st} -> ${sample.st}`
      );
      assert.ok(Math.abs(a.top - b.top) <= TOLERANCE, `E: clicked row moved ${b.top} -> ${a.top}`);
    }
  }
  console.log(
    `\nE 展开旧轮次: scrollTop ${before.st} -> [${[...sts].join(', ')}], row ${clickedKey} 位置 ${b.top} -> [${[...tops].join(', ')}]`
  );
}

console.log(`\nreport -> ${outPath}`);
if (reportOnly) {
  console.log('REPORT_ONLY：已记录基线，未执行断言');
}
