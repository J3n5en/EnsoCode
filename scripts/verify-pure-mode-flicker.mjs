// 纯净模式布局/闪烁验收（真实 Electron renderer 逐帧采样）。
// 先起隔离 dev 实例：
//   Xvfb :99 -screen 0 1440x1000x24
//   DISPLAY=:99 ENSO_USER_DATA_DIR=/tmp/enso-pure ENSO_CDP_PORT=9333 \
//     ./node_modules/.bin/electron-vite dev
// 再跑：
//   ENSO_CDP_PORT=9333 node scripts/verify-pure-mode-flicker.mjs
//
// 逐帧采样（rAF）：每个切换帧都记录可视层（冻结遮罩或真实时间线）的
// 可见行数、锚点行相对视口偏移、scrollTop/scrollHeight、遮罩是否完整覆盖。
// 断言：
// 1) 首次挂载（非虚拟化全量渲染）第一帧就是裁剪态，不出现先展开再收起；
// 2) session-tabs 的纯净模式 icon 按钮在贴底/中段/顶部即时切换（双向）时：
//    - 每一帧可视层都有内容、锚点行可见且位置漂移 <= TOLERANCE；
//    - 冻结遮罩期间必须完整覆盖滚动区，撤掉后真实时间线仍保持锚点；
//    - 按钮本身在导航栏位置不移动；
// 3) 中段直接切换全局设置时同样逐帧不跳。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

/** 允许的像素抖动：布局取整而已，不是位移 */
const TOLERANCE = 6;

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
  const { PureModeToggleButton } = await import('/components/chat/PureModeToggleButton.tsx?t=' + Date.now());
  const { buildTimeline } = await import('/stores/sessions/timeline.ts');
  const settings = window.__stores.settings;
  const runId = Date.now();

  const SETTINGS_ON = {
    compactReadOnlyTools: false,
    expandLiveReasoning: true,
    autoCollapseTurns: false,
    autoCollapseOldTurns: false,
    pureModeEnabled: true,
    pureModeKeepTurns: 3,
    collapseCompletedActivity: false,
    collapseLiveActivity: false,
    expandLiveEdits: true,
    autoExpandImageViews: true,
    liveActivityFoldDelaySec: 5,
  };
  const saved = {};
  for (const key of Object.keys(SETTINGS_ON)) saved[key] = settings.getState()[key];
  settings.setState(SETTINGS_ON);

  const THINK = Array.from({ length: 10 }, (_, i) => 'thinking line ' + i).join('\\n');
  const ANSWER = Array.from({ length: 3 }, (_, i) => 'answer paragraph ' + i + '：' + 'detail '.repeat(24)).join('\\n\\n');
  const messages = [];
  for (let turn = 0; turn < 40; turn++) {
    messages.push({ role: 'user', entryId: 'u-' + turn, content: [{ type: 'text', text: 'question ' + turn }] });
    messages.push({
      role: 'assistant',
      content: [
        { type: 'thinking', text: 'turn ' + turn + '\\n' + THINK },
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
  const items = buildTimeline(messages, false);

  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const frames = async (n) => {
    for (let i = 0; i < n; i++) await frame();
  };
  const round = (n) => Math.round(n * 10) / 10;
  const rectDiff = (a, b) => Math.abs(a - b);

  const makeHost = () => {
    const host = document.createElement('div');
    host.style.cssText =
      'position:fixed;top:0;left:0;z-index:2147483646;width:900px;height:720px;display:flex;flex-direction:column;background:#fff';
    document.body.append(host);
    return host;
  };

  const mount = async (host, conversationId, options = {}) => {
    const root = ReactDOM.createRoot(host);
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(
          'div',
          {
            'data-enso': 'session-tabs',
            style: {
              display: 'flex',
              alignItems: 'center',
              height: '32px',
              flexShrink: 0,
              padding: '0 8px',
              borderBottom: '1px solid #ddd',
              background: '#fff',
            },
          },
          React.createElement(PureModeToggleButton, { conversationId })
        ),
        React.createElement(
          'div',
          { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } },
          React.createElement(MessageTimeline, {
            items,
            busy: false,
            running: false,
            emptyTitle: 'pure-mode',
            virtualize: options.virtualize !== false,
            conversationId,
          })
        )
      )
    );
    return root;
  };

  const runFirstFrame = async () => {
    settings.setState({ pureModeEnabled: true, pureModeKeepTurns: 3 });
    const host = makeHost();
    const root = ReactDOM.createRoot(host);
    const samples = [];
    let live = true;
    const sample = () => {
      if (!live) return;
      const thinking = host.querySelectorAll('[data-enso="thinking"]').length;
      const users = host.querySelectorAll('[data-enso="message-user"]').length;
      if (users > 0) samples.push({ thinking, users });
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    root.render(
      React.createElement(MessageTimeline, {
        items,
        busy: false,
        running: false,
        emptyTitle: 'pure-mode',
        virtualize: false,
        conversationId: 'pure-first-frame-' + runId,
      })
    );
    await frames(8);
    live = false;
    root.unmount();
    host.remove();
    return { seen: samples.length > 0, first: samples[0] ?? null, samples: samples.slice(0, 4) };
  };

  const readVisibleLayer = (host, anchorKey, scrollerRect) => {
    const overlay = document.querySelector('[data-enso="pure-mode-freeze"]');
    if (overlay) {
      const inner = overlay.firstElementChild;
      const ovr = overlay.getBoundingClientRect();
      const boxes = inner
        ? [...inner.querySelectorAll('[data-nav-key]')].map((el) => ({
            key: el.getAttribute('data-nav-key'),
            rect: el.getBoundingClientRect(),
          }))
        : [];
      const visible = boxes.filter(
        (b) => b.rect.bottom > ovr.top + 1 && b.rect.top < ovr.bottom - 1 && b.rect.height > 0.5
      );
      const anchor = anchorKey ? boxes.find((b) => b.key === anchorKey) : null;
      const style = window.getComputedStyle(overlay);
      return {
        freeze: true,
        covered:
          ovr.left <= scrollerRect.left + 1 &&
          ovr.top <= scrollerRect.top + 1 &&
          ovr.right >= scrollerRect.right - 1 &&
          ovr.bottom >= scrollerRect.bottom - 1,
        opaque: Boolean(style.backgroundColor) && style.backgroundColor !== 'transparent',
        vis: visible.length,
        anchorTop: anchor ? round(anchor.rect.top - ovr.top) : null,
        anchorVisible: anchor
          ? anchor.rect.bottom > ovr.top + 1 && anchor.rect.top < ovr.bottom - 1
          : false,
        scrollTop: inner ? round(inner.scrollTop) : null,
      };
    }
    const scroller = host.querySelector('[data-virtuoso-scroller]');
    if (!scroller) return null;
    const vr = scroller.getBoundingClientRect();
    const boxes = [...scroller.querySelectorAll('[data-nav-key]')].map((el) => ({
      key: el.getAttribute('data-nav-key'),
      rect: el.getBoundingClientRect(),
    }));
    const visible = boxes.filter(
      (b) => b.rect.bottom > vr.top + 1 && b.rect.top < vr.bottom - 1 && b.rect.height > 0.5
    );
    const anchor = anchorKey ? boxes.find((b) => b.key === anchorKey) : null;
    return {
      freeze: false,
      covered: false,
      opaque: true,
      vis: visible.length,
      anchorTop: anchor ? round(anchor.rect.top - vr.top) : null,
      anchorVisible: anchor
        ? anchor.rect.bottom > vr.top + 1 && anchor.rect.top < vr.bottom - 1
        : false,
      scrollTop: round(scroller.scrollTop),
    };
  };

  const runToggleCase = async (label, place, mode = 'button') => {
    const convId = 'pure-case-' + label + '-' + runId;
    settings.setState({ pureModeEnabled: true, pureModeKeepTurns: 3 });
    const host = makeHost();
    const root = await mount(host, convId);
    try {
      await frames(90);
      let scroller = host.querySelector('[data-virtuoso-scroller]');
      if (!scroller) throw new Error(label + ': no virtuoso scroller');
      if (place === 'bottom') {
        scroller.scrollTop = scroller.scrollHeight;
      } else {
        scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
        scroller.scrollTop = place === 'mid' ? Math.floor(scroller.scrollHeight * 0.35) : place;
      }
      await frames(15);
      scroller = host.querySelector('[data-virtuoso-scroller]');
      const vr0 = scroller.getBoundingClientRect();
      const visibleBefore = [...scroller.querySelectorAll('[data-nav-key]')]
        .map((el) => ({ el, rect: el.getBoundingClientRect() }))
        .filter((b) => b.rect.bottom > vr0.top + 1 && b.rect.top < vr0.bottom - 1 && b.rect.height > 0.5);
      const anchorRow =
        visibleBefore
          .map((b) => ({ el: b.el, rect: b.rect }))
          .find((b) => b.el.querySelector('[data-enso="message-user"]')) ?? visibleBefore[0];
      if (!anchorRow) throw new Error(label + ': no visible anchor row');
      const anchorKey = anchorRow.el.getAttribute('data-nav-key');
      const baselineTop = round(anchorRow.rect.top - vr0.top);
      const baselineVis = visibleBefore.length;
      const button = host.querySelector('[data-enso="session-tabs"] [data-enso="pure-mode-toggle"]');
      if (!button) throw new Error(label + ': no pure mode button in session-tabs');
      const buttonRect = button.getBoundingClientRect();
      const samples = [];
      let live = true;
      let phase = 'before';
      const sampler = () => {
        if (!live) return;
        const sc = host.querySelector('[data-virtuoso-scroller]');
        if (!sc) {
          samples.push({ phase, layer: null });
          requestAnimationFrame(sampler);
          return;
        }
        samples.push({
          phase,
          layer: readVisibleLayer(host, anchorKey, sc.getBoundingClientRect()),
          scrollerScrollTop: round(sc.scrollTop),
          scrollerScrollHeight: sc.scrollHeight,
          button: (() => {
            const b = host.querySelector('[data-enso="session-tabs"] [data-enso="pure-mode-toggle"]');
            if (!b) return null;
            const rect = b.getBoundingClientRect();
            return {
              top: round(rect.top - buttonRect.top),
              left: round(rect.left - buttonRect.left),
              pressed: b.getAttribute('aria-pressed'),
            };
          })(),
        });
        requestAnimationFrame(sampler);
      };
      requestAnimationFrame(sampler);
      await frame();
      const toggle = () => {
        if (mode === 'button') {
          const b = host.querySelector('[data-enso="session-tabs"] [data-enso="pure-mode-toggle"]');
          if (!b) throw new Error(label + ': button disappeared');
          b.click();
        } else {
          settings.setState({ pureModeEnabled: !settings.getState().pureModeEnabled });
        }
      };
      toggle();
      phase = 'off';
      await frames(32);
      toggle();
      phase = 'on';
      await frames(32);
      live = false;
      const after = samples.filter((s) => s.phase !== 'before');
      const visibleFrames = after.filter((s) => s.layer);
      const drifts = visibleFrames
        .filter((s) => s.layer.anchorTop !== null)
        .map((s) => Math.abs(s.layer.anchorTop - baselineTop));
      const maxDrift = drifts.length ? Math.max(...drifts) : null;
      const blankFrames = visibleFrames.filter((s) => s.layer.vis === 0).length;
      const hiddenAnchorFrames = visibleFrames.filter((s) => !s.layer.anchorVisible).length;
      const freezeFrames = visibleFrames.filter((s) => s.layer.freeze).length;
      const badCoverFrames = visibleFrames.filter(
        (s) => s.layer.freeze && (!s.layer.covered || !s.layer.opaque)
      ).length;
      const liveFrames = visibleFrames.filter((s) => !s.layer.freeze);
      const lastLive = liveFrames.slice(-3);
      const finalScrollTopStable =
        lastLive.length >= 2 &&
        lastLive.every((s) => s.scrollerScrollTop === lastLive[lastLive.length - 1].scrollerScrollTop);
      const buttonDrifts = after
        .map((s) => s.button)
        .filter((b) => b !== null)
        .map((b) => Math.max(Math.abs(b.top), Math.abs(b.left)));
      const maxButtonDrift = buttonDrifts.length ? Math.max(...buttonDrifts) : null;
      const firstAfter = visibleFrames.slice(0, 12).map((s) => ({
        phase: s.phase,
        layer: s.layer,
        liveSt: s.scrollerScrollTop,
        liveSh: s.scrollerScrollHeight,
        pressed: s.button?.pressed,
      }));
      return {
        label,
        place,
        mode,
        baseline: { vis: baselineVis, anchorTop: baselineTop, anchorKey },
        frames: visibleFrames.length,
        freezeFrames,
        liveFrames: liveFrames.length,
        maxDrift,
        blankFrames,
        hiddenAnchorFrames,
        badCoverFrames,
        maxButtonDrift,
        finalScrollTopStable,
        lastLive,
        firstAfter,
      };
    } finally {
      root.unmount();
      host.remove();
      document.querySelector('[data-enso="pure-mode-freeze"]')?.remove();
    }
  };

  const runInitialVirtualized = async () => {
    settings.setState({ pureModeEnabled: true, pureModeKeepTurns: 3 });
    const host = makeHost();
    const root = ReactDOM.createRoot(host);
    const samples = [];
    let live = true;
    const sample = () => {
      if (!live) return;
      const sc = host.querySelector('[data-virtuoso-scroller]');
      const rows = host.querySelectorAll('[data-nav-key]').length;
      if (sc && rows > 0) samples.push({ rows, sh: sc.scrollHeight, st: Math.round(sc.scrollTop) });
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    root.render(
      React.createElement(MessageTimeline, {
        items,
        busy: false,
        running: false,
        emptyTitle: 'pure-mode',
        virtualize: true,
        conversationId: 'pure-initial-virtual-' + runId,
      })
    );
    await frames(90);
    live = false;
    root.unmount();
    host.remove();
    const first = samples[0] ?? null;
    const final = samples[samples.length - 1] ?? null;
    return { seen: samples.length > 0, first, final };
  };

  try {
    return {
      firstFrame: await runFirstFrame(),
      initialVirtualized: await runInitialVirtualized(),
      cases: [
        await runToggleCase('bottom', 'bottom'),
        await runToggleCase('mid', 'mid'),
        await runToggleCase('top', 0),
        await runToggleCase('settings-mid', 'mid', 'settings'),
      ],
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

assert.equal(result.firstFrame.seen, true, '首帧未渲染用户行');
assert.equal(
  result.firstFrame.first?.thinking,
  3,
  `首帧思考块数应为最近 3 轮=3，实际 ${result.firstFrame.first?.thinking}`
);
for (const sample of result.firstFrame.samples) {
  assert.equal(sample.thinking, 3, '首帧后不应出现先展开再收起');
}
assert.equal(result.initialVirtualized.seen, true, '虚拟化首帧未渲染内容');
assert.ok(
  result.initialVirtualized.first &&
    result.initialVirtualized.final &&
    result.initialVirtualized.first.sh <= result.initialVirtualized.final.sh * 1.15,
  `虚拟化首帧高度偏大（疑似先展开再裁剪）：${JSON.stringify(result.initialVirtualized)}`
);

for (const run of result.cases) {
  const summary = {
    label: run.label,
    frames: run.frames,
    freezeFrames: run.freezeFrames,
    liveFrames: run.liveFrames,
    maxDrift: run.maxDrift,
    blankFrames: run.blankFrames,
    hiddenAnchorFrames: run.hiddenAnchorFrames,
    badCoverFrames: run.badCoverFrames,
    maxButtonDrift: run.maxButtonDrift,
    finalScrollTopStable: run.finalScrollTopStable,
  };
  console.log(JSON.stringify(summary));
  assert.ok(run.frames > 30, `${run.label}: 采样帧数不足`);
  assert.equal(run.blankFrames, 0, `${run.label}: 出现空白帧`);
  assert.equal(run.hiddenAnchorFrames, 0, `${run.label}: 锚点行在可视层消失`);
  assert.equal(run.badCoverFrames, 0, `${run.label}: 冻结遮罩未完整覆盖或不透明`);
  assert.ok(
    run.maxDrift !== null && run.maxDrift <= TOLERANCE,
    `${run.label}: 可视层锚点漂移 ${run.maxDrift}px > ${TOLERANCE}px`
  );
  assert.ok(
    run.maxButtonDrift !== null && run.maxButtonDrift <= TOLERANCE,
    `${run.label}: 导航栏按钮位置漂移 ${run.maxButtonDrift}px > ${TOLERANCE}px`
  );
  assert.ok(run.liveFrames >= 20, `${run.label}: 冻结遮罩没有及时撤掉`);
  assert.equal(run.finalScrollTopStable, true, `${run.label}: 最终 scrollTop 不稳定`);
}
console.log('OK：纯净模式首帧直接裁剪；session-tabs icon 按钮切换与全局开关逐帧无闪烁/无布局跳动');
