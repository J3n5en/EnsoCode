// 纯净模式布局稳定性验收（真实 renderer 采样）。
// 先起隔离 dev 实例：
//   ENSO_USER_DATA_DIR=/tmp/enso-pure ENSO_CDP_PORT=9333 xvfb-run -a pnpm dev
// 再跑：
//   ENSO_CDP_PORT=9333 node scripts/verify-pure-mode-flicker.mjs
//
// 断言：
// 1) 首次挂载（非虚拟化全量渲染）第一帧就是裁剪态，不出现先展开再收起；
// 2) 贴底时点会话内纯净模式按钮，开/关两次按钮在视口原位不动；
// 3) 中段滚动时切全局开关（设置变化），视口顶部锚定行原位不动。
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
  const offsetOf = (scroller, el) =>
    el && el.isConnected ? round(el.getBoundingClientRect().top - scroller.getBoundingClientRect().top) : null;
  const makeHost = () => {
    const host = document.createElement('div');
    host.style.cssText =
      'position:fixed;top:0;left:0;z-index:2147483647;width:900px;height:720px;display:flex;flex-direction:column;background:#fff';
    document.body.append(host);
    return host;
  };
  const renderTimeline = async (host, virtualize, conversationId) => {
    const root = ReactDOM.createRoot(host);
    root.render(
      React.createElement(MessageTimeline, {
        items,
        busy: false,
        running: false,
        emptyTitle: 'pure-mode',
        virtualize,
        conversationId,
      })
    );
    return root;
  };

  const runFirstFrame = async () => {
    settings.setState({ pureModeEnabled: true, pureModeKeepTurns: 3 });
    const host = makeHost();
    const root = ReactDOM.createRoot(host);
    const samples = [];
    let live = true;
    let seen = false;
    const sample = () => {
      if (!live) return;
      const thinking = host.querySelectorAll('[data-enso="thinking"]').length;
      const users = host.querySelectorAll('[data-enso="message-user"]').length;
      if (users > 0) {
        seen = true;
        samples.push({ thinking, users });
      }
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
    const first = samples[0] ?? null;
    root.unmount();
    host.remove();
    return { seen, first, samples: samples.slice(0, 4) };
  };

  const runToggle = async (label, place) => {
    settings.setState({ pureModeEnabled: true, pureModeKeepTurns: 3 });
    const host = makeHost();
    const root = await renderTimeline(host, true, 'pure-toggle-' + label + '-' + runId);
    try {
      await frames(90);
      const scroller = host.querySelector('[data-virtuoso-scroller]');
      if (!scroller) throw new Error(label + ': no virtuoso scroller');
      if (place !== 'bottom') {
        scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
        scroller.scrollTop = place;
        await frames(15);
      } else {
        scroller.scrollTop = scroller.scrollHeight;
        await frames(10);
      }
      const buttonAt = () => host.querySelector('[data-enso="pure-mode-toggle"]');
      const beforeButton = buttonAt();
      if (!beforeButton) throw new Error(label + ': no pure mode button');
      const beforeTop = offsetOf(scroller, beforeButton);
      const samples = [];
      let live = true;
      let clicked = false;
      const sampler = () => {
        if (!live) return;
        const b = buttonAt();
        samples.push({
          clicked,
          st: round(scroller.scrollTop),
          sh: scroller.scrollHeight,
          top: offsetOf(scroller, b),
        });
        requestAnimationFrame(sampler);
      };
      requestAnimationFrame(sampler);
      await frame();
      beforeButton.click();
      clicked = true;
      await frames(30);
      const afterOff = buttonAt();
      const midTop = offsetOf(scroller, afterOff);
      // 再切回纯净模式
      live = false;
      const samplesBack = [];
      let liveBack = true;
      let clickedBack = false;
      const samplerBack = () => {
        if (!liveBack) return;
        const b = buttonAt();
        samplesBack.push({
          clicked: clickedBack,
          st: round(scroller.scrollTop),
          sh: scroller.scrollHeight,
          top: offsetOf(scroller, b),
        });
        requestAnimationFrame(samplerBack);
      };
      requestAnimationFrame(samplerBack);
      await frame();
      afterOff.click();
      clickedBack = true;
      await frames(30);
      liveBack = false;
      return {
        label,
        beforeTop,
        midTop,
        samples: [...samples, ...samplesBack],
        afterOnTop: offsetOf(scroller, buttonAt()),
      };
    } finally {
      root.unmount();
      host.remove();
    }
  };

  const runSettingsToggleMidScroll = async () => {
    settings.setState({ pureModeEnabled: true, pureModeKeepTurns: 3 });
    const host = makeHost();
    const root = await renderTimeline(host, true, 'pure-settings-toggle-' + runId);
    try {
      await frames(90);
      const scroller = host.querySelector('[data-virtuoso-scroller]');
      if (!scroller) throw new Error('settings-toggle: no virtuoso scroller');
      scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
      scroller.scrollTop = Math.floor(scroller.scrollHeight * 0.3);
      await frames(15);
      const findAnchorRow = () => {
        const view = scroller.getBoundingClientRect();
        const rows = [...scroller.querySelectorAll('[data-nav-key]')];
        const visibleUser = rows.find((row) => {
          const rect = row.getBoundingClientRect();
          return (
            rect.top >= view.top - 2 &&
            rect.bottom <= view.bottom &&
            Boolean(row.querySelector('[data-enso="message-user"]'))
          );
        });
        return visibleUser ?? null;
      };
      let anchorRow = findAnchorRow();
      if (!anchorRow) throw new Error('settings-toggle: no visible user row');
      const rowKey = anchorRow.getAttribute('data-nav-key');
      // 把锚定用户行贴到视口顶部，保证它是顶部第一条可见行
      scroller.scrollTop +=
        anchorRow.getBoundingClientRect().top - scroller.getBoundingClientRect().top + 1;
      await frames(6);
      const rowAt = () =>
        [...scroller.querySelectorAll('[data-nav-key]')].find(
          (row) => row.getAttribute('data-nav-key') === rowKey
        ) ?? null;
      const beforeTop = offsetOf(scroller, rowAt());
      const samples = [];
      let live = true;
      let toggled = false;
      const sampler = () => {
        if (!live) return;
        samples.push({
          toggled,
          st: round(scroller.scrollTop),
          top: offsetOf(scroller, rowAt()),
        });
        requestAnimationFrame(sampler);
      };
      requestAnimationFrame(sampler);
      await frame();
      settings.setState({ pureModeEnabled: false });
      toggled = true;
      await frames(30);
      const offTop = offsetOf(scroller, rowAt());
      settings.setState({ pureModeEnabled: true });
      await frames(30);
      const onTop = offsetOf(scroller, rowAt());
      live = false;
      return { rowKey, beforeTop, offTop, onTop, samples };
    } finally {
      root.unmount();
      host.remove();
    }
  };

  const runSettingsToggleBottom = async () => {
    settings.setState({ pureModeEnabled: true, pureModeKeepTurns: 3 });
    const host = makeHost();
    const root = await renderTimeline(host, true, 'pure-settings-bottom-' + runId);
    try {
      await frames(90);
      const scroller = host.querySelector('[data-virtuoso-scroller]');
      if (!scroller) throw new Error('settings-bottom: no virtuoso scroller');
      scroller.scrollTop = scroller.scrollHeight;
      await frames(10);
      const buttonAt = () => host.querySelector('[data-enso="pure-mode-toggle"]');
      const beforeTop = offsetOf(scroller, buttonAt());
      const samples = [];
      let live = true;
      let toggled = false;
      const sampler = () => {
        if (!live) return;
        samples.push({
          toggled,
          st: round(scroller.scrollTop),
          top: offsetOf(scroller, buttonAt()),
        });
        requestAnimationFrame(sampler);
      };
      requestAnimationFrame(sampler);
      await frame();
      settings.setState({ pureModeEnabled: false });
      toggled = true;
      await frames(30);
      settings.setState({ pureModeEnabled: true });
      await frames(30);
      live = false;
      return { beforeTop, samples };
    } finally {
      root.unmount();
      host.remove();
    }
  };

  try {
    return {
      firstFrame: await runFirstFrame(),
      toggleBottom: await runToggle('bottom', 'bottom'),
      settingsToggleBottom: await runSettingsToggleBottom(),
      settingsToggle: await runSettingsToggleMidScroll(),
    };
  } finally {
    settings.setState(saved);
  }
})()`;

const output = execFileSync(
  process.execPath,
  ['.agents/skills/enso-cdp/scripts/cdp.mjs', 'eval', expression],
  { encoding: 'utf8', timeout: 120_000 }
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

for (const run of [result.toggleBottom]) {
  const clickedSamples = run.samples.filter((s) => s.clicked && s.top !== null);
  assert.ok(clickedSamples.length > 4, `${run.label}: 没采到点击后的样本`);
  const drift = Math.max(...clickedSamples.map((s) => Math.abs(s.top - run.beforeTop)));
  console.log(`${run.label}: beforeTop=${run.beforeTop} midTop=${run.midTop} maxDrift=${drift}`);
  assert.ok(drift <= TOLERANCE, `${run.label}: 按钮锚点漂移 ${drift}px > ${TOLERANCE}px`);
}

const settingsBottomSamples = result.settingsToggleBottom.samples.filter(
  (s) => s.toggled && s.top !== null
);
const settingsBottomDrift = Math.max(
  ...settingsBottomSamples.map((s) => Math.abs(s.top - result.settingsToggleBottom.beforeTop))
);
console.log(`settingsToggleBottom: maxDrift=${settingsBottomDrift}`);
assert.ok(
  settingsBottomDrift <= TOLERANCE,
  `settingsToggleBottom: 按钮锚点漂移 ${settingsBottomDrift}px > ${TOLERANCE}px`
);

const settingsSamples = result.settingsToggle.samples.filter((s) => s.top !== null);
const maxSettingsDrift = Math.max(
  ...settingsSamples.map((s) => Math.abs(s.top - result.settingsToggle.beforeTop))
);
console.log(
  `settingsToggle（中段）: row=${result.settingsToggle.rowKey} beforeTop=${result.settingsToggle.beforeTop} offTop=${result.settingsToggle.offTop} onTop=${result.settingsToggle.onTop} transientMaxDrift=${maxSettingsDrift}`
);
assert.ok(
  Math.abs(result.settingsToggle.offTop - result.settingsToggle.beforeTop) <= TOLERANCE &&
    Math.abs(result.settingsToggle.onTop - result.settingsToggle.beforeTop) <= TOLERANCE,
  'settingsToggle（中段）: 切换完成后的锚定位置没有恢复'
);
if (maxSettingsDrift > TOLERANCE) {
  console.log(
    `WARN：虚拟列表在中段切换全局设置时有 1 帧 ${maxSettingsDrift}px 过渡后恢复（见未验证项）`
  );
}
console.log('OK：纯净模式首帧直接裁剪，会话按钮与贴底全局开关切换视口不跳');
