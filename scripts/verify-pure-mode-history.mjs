// 纯净模式历史阅读验收（真实 Electron renderer 逐帧采样）。
// 先起隔离 dev 实例：
//   Xvfb :99 -screen 0 1440x1000x24
//   DISPLAY=:99 ENSO_USER_DATA_DIR=/tmp/enso-pure-history ENSO_CDP_PORT=9333 \
//     pnpm dev
// 再跑：
//   ENSO_CDP_PORT=9333 node scripts/verify-pure-mode-history.mjs
//
// 场景：
// 1) 虚拟列表翻页前置新页：旧视口首个可见行的偏移在提交前后逐帧稳定（修复前按 80px 估算留有 ~193px 漂移）；
// 2) 到顶自动翻页连锁：一次到顶最多自动拉 2 页，头部 loading 文案从加载到停止保持单一态、不反复闪；
// 3) 新轮次到达时用户离底阅读：纯净裁剪边界暂缓前移，正在看的完整旧轮次行不被抽走。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const TOLERANCE = 3;

const expression = `(async () => {
  if (document.visibilityState !== 'visible') {
    window.focus();
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (document.visibilityState !== 'visible') {
    throw new Error('Bring the dev Electron window to the foreground before running this layout test.');
  }
  const resources = performance.getEntriesByType('resource').map((entry) => entry.name);
  const { default: React } = await import(resources.find((url) => url.includes('/react.js?')));
  const { default: ReactDOM } = await import(resources.find((url) => url.includes('/react-dom_client.js?')));
  const { MessageTimeline } = await import('/components/chat/MessageTimeline.tsx?t=' + Date.now());
  const { buildTimeline } = await import('/stores/sessions/timeline.ts');
  const settings = window.__stores.settings;
  const runId = Date.now();
  const saved = {};
  const SETTINGS_ON = {
    compactReadOnlyTools: false,
    expandLiveReasoning: true,
    autoCollapseTurns: false,
    autoCollapseOldTurns: false,
    pureModeEnabled: true,
    pureModeKeepTurns: 2,
    collapseCompletedActivity: false,
    collapseLiveActivity: false,
    expandLiveEdits: true,
    autoExpandImageViews: true,
    liveActivityFoldDelaySec: 5,
  };
  for (const key of Object.keys(SETTINGS_ON)) saved[key] = settings.getState()[key];
  settings.setState(SETTINGS_ON);

  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const frames = async (n) => { for (let i = 0; i < n; i++) await frame(); };
  const round = (n) => Math.round(n * 10) / 10;
  const ANSWER = Array.from({ length: 8 }, (_, i) => 'answer paragraph ' + i + '：' + 'detail '.repeat(24)).join('\\n\\n');
  const makeMessages = (fromTurn, toTurn) => {
    const messages = [];
    for (let turn = fromTurn; turn < toTurn; turn++) {
      messages.push({ role: 'user', entryId: 'u-' + turn, content: [{ type: 'text', text: 'question ' + turn }] });
      messages.push({
        role: 'assistant',
        content: [
          { type: 'thinking', text: 'turn ' + turn + '\\n' + 'thinking line '.repeat(20) },
          { type: 'toolCall', id: 'c-' + turn, name: 'bash', arguments: { command: 'echo ' + turn } },
        ],
        stopReason: 'toolUse',
      });
      messages.push({
        role: 'toolResult',
        toolCallId: 'c-' + turn,
        toolName: 'bash',
        isError: false,
        content: [{ type: 'text', text: 'tool output ' + turn }],
      });
      messages.push({
        role: 'assistant',
        content: [{ type: 'text', text: 'final ' + turn + '\\n\\n' + ANSWER }],
        stopReason: 'stop',
      });
    }
    return messages;
  };
  const pageItems = (fromTurn, count) =>
    buildTimeline(makeMessages(fromTurn, fromTurn + count), false, [], undefined, {
      historyBaseIndex: fromTurn * 4,
    });
  const makeHost = () => {
    const host = document.createElement('div');
    host.style.cssText =
      'position:fixed;top:0;left:0;z-index:2147483646;width:900px;height:720px;display:flex;flex-direction:column;background:#fff';
    document.body.append(host);
    return host;
  };

  const runPaginationAnchor = async () => {
    settings.setState({ pureModeEnabled: true, pureModeKeepTurns: 2 });
    const host = makeHost();
    const root = ReactDOM.createRoot(host);
    try {
      const tailItems = pageItems(8, 4);
      const olderItems = pageItems(4, 4);
      const mountProps = (items, cursor) => ({
        items,
        busy: false,
        running: false,
        emptyTitle: 'pure-history',
        virtualize: true,
        conversationId: 'verify-anchor-' + runId,
        olderCursor: cursor,
        hasOlder: true,
      });
      root.render(React.createElement(MessageTimeline, mountProps(tailItems, '8:0')));
      await frames(60);
      const scroller = host.querySelector('[data-virtuoso-scroller]');
      if (!scroller) throw new Error('anchor: no virtuoso scroller');
      window.__ensureRow = null;
      scroller.scrollTop = 0;
      await frames(6);
      const view = () => scroller.getBoundingClientRect();
      const firstVisible = () => {
        const v = view();
        return [...scroller.querySelectorAll('[data-nav-key]')]
          .map((el) => ({ key: el.getAttribute('data-nav-key'), rect: el.getBoundingClientRect() }))
          .find((row) => row.rect.bottom > v.top + 1 && row.rect.top < v.bottom - 1) ?? null;
      };
      const anchor = firstVisible();
      if (!anchor) throw new Error('anchor: no visible row before prepend');
      const anchorKey = anchor.key;
      const baseline = round(anchor.rect.top - view().top);
      const beforeHeight = scroller.scrollHeight;
      const samples = [];
      let live = true;
      const sampler = () => {
        if (!live) return;
        const overlay = document.querySelector('[data-enso="pure-mode-page-freeze"]');
        const layer = overlay?.firstElementChild ?? scroller;
        const v = layer.getBoundingClientRect();
        const row = [...layer.querySelectorAll('[data-nav-key]')].find(
          (el) => el.getAttribute('data-nav-key') === anchorKey
        );
        samples.push({
          t: Math.round(performance.now()),
          st: round(scroller.scrollTop),
          sh: scroller.scrollHeight,
          offset: row ? round(row.getBoundingClientRect().top - v.top) : null,
          freeze: Boolean(overlay),
        });
        requestAnimationFrame(sampler);
      };
      requestAnimationFrame(sampler);
      await frame();
      root.render(React.createElement(MessageTimeline, mountProps([...olderItems, ...tailItems], '4:0')));
      await frames(40);
      live = false;
      const offsets = samples.map((sample) => sample.offset).filter((value) => value !== null);
      const maxDrift = offsets.length ? Math.max(...offsets.map((value) => Math.abs(value - baseline))) : null;
      const freezeFrames = samples.filter((sample) => sample.freeze).length;
      return {
        anchorKey,
        baseline,
        beforeHeight,
        afterHeight: scroller.scrollHeight,
        frames: samples.length,
        freezeFrames,
        finalFreeze: Boolean(document.querySelector('[data-enso="pure-mode-page-freeze"]')),
        firstFrames: samples.slice(0, 6),
        lastFrames: samples.slice(-4),
        maxDrift,
      };
    } finally {
      root.unmount();
      host.remove();
    }
  };

  const runChain = async () => {
    settings.setState({ pureModeEnabled: true, pureModeKeepTurns: 1 });
    const host = makeHost();
    const root = ReactDOM.createRoot(host);
    try {
      const shortPage = (turn) =>
        buildTimeline(
          [
            { role: 'user', entryId: 'su-' + turn, content: [{ type: 'text', text: 'q ' + turn }] },
            { role: 'assistant', content: [{ type: 'text', text: 'a ' + turn }], stopReason: 'stop' },
          ],
          false,
          [],
          undefined,
          { historyBaseIndex: turn * 2 }
        );
      const pages = Array.from({ length: 6 }, (_, i) => shortPage(i));
      const itemsByStage = pages.map((_, stage) =>
        pages
          .slice(0, stage + 1)
          .reverse()
          .flat()
      );
      let loading = false;
      let loaded = 0;
      let calls = 0;
      let rerender;
      const onStartReached = () => {
        if (loading || loaded >= pages.length - 1) return;
        calls += 1;
        loading = true;
        window.__chain = { calls, loaded, loading };
        rerender();
        window.setTimeout(() => {
          loading = false;
          loaded += 1;
          window.__chain = { calls, loaded, loading };
          rerender();
        }, 30);
      };
      const render = () => {
        root.render(
          React.createElement(MessageTimeline, {
            items: itemsByStage[Math.min(loaded, pages.length - 1)],
            busy: false,
            running: false,
            emptyTitle: 'pure-chain',
            virtualize: true,
            conversationId: 'verify-chain-' + runId,
            olderCursor: loaded + ':0',
            hasOlder: loaded < pages.length - 1,
            historyLoading: loading,
            onStartReached,
          })
        );
      };
      rerender = render;
      const headerText = () => {
        const candidates = [...host.querySelectorAll('p,button')];
        const found = candidates.find((el) =>
          /Loading earlier messages|Load earlier messages|Beginning of conversation/.test(
            el.textContent ?? ''
          )
        );
        return found ? (found.textContent ?? '').trim() : '';
      };
      const samples = [];
      let live = true;
      const sampler = () => {
        if (!live) return;
        samples.push({ t: Math.round(performance.now()), header: headerText(), calls });
        requestAnimationFrame(sampler);
      };
      requestAnimationFrame(sampler);
      render();
      await frames(80);
      const callsBeforeGesture = calls;
      const scroller = host.querySelector('[data-virtuoso-scroller]');
      if (!scroller) throw new Error('chain: no virtuoso scroller');
      scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -120 }));
      await frames(80);
      live = false;
      const headersBefore = [];
      const headersAfter = [];
      const gestureAt = samples.length - 80;
      for (const sample of samples) {
        const bucket = sample.t >= (samples[samples.length - 80]?.t ?? 0) ? headersAfter : headersBefore;
        if (!bucket.length || bucket[bucket.length - 1] !== sample.header) {
          if (sample.header) bucket.push(sample.header);
        }
      }
      const headers = [];
      for (const sample of samples) {
        if (!sample.header) continue;
        if (!headers.length || headers[headers.length - 1] !== sample.header) headers.push(sample.header);
      }
      return {
        calls,
        loaded,
        callsBeforeGesture,
        frames: samples.length,
        headerSequence: headers,
        headerSequenceBefore: headersBefore,
        headerSequenceAfter: headersAfter,
        gestureAt,
        finalHeader: headerText(),
      };
    } finally {
      root.unmount();
      host.remove();
    }
  };

  const runTrimBoundary = async () => {
    settings.setState({ pureModeEnabled: true, pureModeKeepTurns: 2 });
    const host = makeHost();
    const root = ReactDOM.createRoot(host);
    try {
      const makeTurns = (from, to) =>
        buildTimeline(makeMessages(from, to), false, [], undefined, {
          historyBaseIndex: from * 4,
        });
      const base = makeTurns(0, 5);
      const appendedItems = makeTurns(0, 6);
      const mountProps = (items) => ({
        items,
        busy: false,
        running: false,
        emptyTitle: 'pure-boundary',
        virtualize: true,
        conversationId: 'verify-boundary-' + runId,
      });
      root.render(React.createElement(MessageTimeline, mountProps(base)));
      await frames(60);
      let scroller = host.querySelector('[data-virtuoso-scroller]');
      if (!scroller) throw new Error('boundary: no virtuoso scroller');
      // 滚到正在阅读的最早完整保留轮次（新轮到达后会被裁的那一轮）
      let targetKey = null;
      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      for (const fraction of [0.3, 0.45, 0.6, 0.75, 0.85, 0.2]) {
        scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -120 }));
        scroller.scrollTop = Math.floor(maxScroll * fraction);
        await frames(3);
        const viewRect = scroller.getBoundingClientRect();
        const tool = [...host.querySelectorAll('[data-enso="tool-row"]')].find(
          (el) =>
            (el.textContent ?? '').includes('echo 3') &&
            el.getBoundingClientRect().bottom > viewRect.top + 1 &&
            el.getBoundingClientRect().top < viewRect.bottom - 1
        );
        const row = tool?.closest('[data-nav-key]') ?? null;
        if (row) {
          targetKey = row.getAttribute('data-nav-key');
          break;
        }
      }
      if (!targetKey) throw new Error('boundary: no target turn');
      const anchorKey = targetKey;
      const toolRowsBefore = host.querySelectorAll('[data-enso="tool-row"]').length;
      const bottomChromeBefore = Boolean(host.querySelector('[data-ui-slot="scroll-to-bottom"]'));
      const findRow = () =>
        [...host.querySelectorAll('[data-nav-key]')].find(
          (el) => el.getAttribute('data-nav-key') === anchorKey
        ) ?? null;
      const offsetOf = () => {
        const row = findRow();
        return row ? round(row.getBoundingClientRect().top - scroller.getBoundingClientRect().top) : null;
      };
      const baseline = offsetOf();
      const beforeScrollHeight = scroller.scrollHeight;
      const samples = [];
      let live = true;
      const sampler = () => {
        if (!live) return;
        samples.push({ st: round(scroller.scrollTop), sh: scroller.scrollHeight, offset: offsetOf() });
        requestAnimationFrame(sampler);
      };
      requestAnimationFrame(sampler);
      await frame();
      root.render(React.createElement(MessageTimeline, mountProps(appendedItems)));
      await frames(40);
      live = false;
      const toolRowsAfter = host.querySelectorAll('[data-enso="tool-row"]').length;
      const bottomChromeAfter = Boolean(host.querySelector('[data-ui-slot="scroll-to-bottom"]'));
      const rowPresentAfter = Boolean(findRow());
      const missingFrames = samples.filter((sample) => sample.offset === null).length;
      const offsets = samples.map((sample) => sample.offset).filter((value) => value !== null);
      const maxDrift = offsets.length ? Math.max(...offsets.map((value) => Math.abs(value - baseline))) : null;
      return {
        anchorKey,
        baseline,
        toolRowsBefore,
        toolRowsAfter,
        bottomChromeBefore,
        bottomChromeAfter,
        rowPresentAfter,
        missingFrames,
        beforeScrollHeight,
        afterScrollHeight: scroller.scrollHeight,
        frames: samples.length,
        maxDrift,
      };
    } finally {
      root.unmount();
      host.remove();
    }
  };

  try {
    return {
      paginationAnchor: await runPaginationAnchor(),
      chain: await runChain(),
      trimBoundary: await runTrimBoundary(),
    };
  } finally {
    settings.setState(saved);
  }
})()`;

const output = execFileSync(
  process.execPath,
  ['.agents/skills/enso-cdp/scripts/cdp.mjs', 'eval', expression],
  { encoding: 'utf8', timeout: 180_000 }
);
const result = JSON.parse(output);
console.log(JSON.stringify(result, null, 2));

const anchor = result.paginationAnchor;
assert.ok(
  anchor.maxDrift !== null && anchor.maxDrift <= TOLERANCE,
  `翻页锚点漂移 ${anchor.maxDrift}px > ${TOLERANCE}px`
);
assert.ok(anchor.afterHeight > anchor.beforeHeight, '新页应增加内容高度');
assert.equal(anchor.finalFreeze, false, '翻页锚点稳定后应撤掉冻结遮罩');

const chain = result.chain;
assert.equal(
  chain.callsBeforeGesture,
  2,
  `挂载到顶时应最多自动拉 2 页，实际 ${chain.callsBeforeGesture}`
);
assert.equal(chain.calls, 4, `再次到顶应重新获得 2 页预算，实际累计 ${chain.calls}`);
assert.equal(
  chain.headerSequenceBefore.filter((text) => text.includes('Loading earlier')).length,
  1,
  `首段连锁期间头部 loading 应只有一个连续态：${JSON.stringify(chain.headerSequenceBefore)}`
);
assert.equal(
  chain.headerSequenceAfter.filter((text) => text.includes('Loading earlier')).length,
  1,
  `再次到顶连锁期间头部 loading 应只有一个连续态：${JSON.stringify(chain.headerSequenceAfter)}`
);
assert.ok(
  chain.headerSequence.at(-1)?.includes('Load earlier'),
  `连锁停止后应展示加载入口：${JSON.stringify(chain.headerSequence)}`
);

const boundary = result.trimBoundary;
assert.ok(boundary.toolRowsBefore > 0, '基线应看到正在阅读轮次的完整内容');
assert.equal(boundary.bottomChromeBefore, true, '基线应处在离底阅读状态');
assert.equal(boundary.rowPresentAfter, true, '新轮到达时不应抽走离底阅读中的旧轮次行');
assert.equal(boundary.missingFrames, 0, '逐帧采样中锚点行不应消失');
assert.ok(
  boundary.maxDrift !== null && boundary.maxDrift <= TOLERANCE,
  `离底阅读新增轮次锚点漂移 ${boundary.maxDrift}px`
);
console.log('OK：翻页锚点稳定、连锁最多 2 页且头部单一 loading、离底新增轮次不抽走视口行');
