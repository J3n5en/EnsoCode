// 「收起全部思考过程」高度闪烁验收。先在隔离 dev 实例里跑起来（临时 userData、拒绝 9222）：
//
//   ENSO_USER_DATA_DIR=/tmp/enso-x ENSO_CDP_PORT=9333 pnpm dev
//   ENSO_CDP_PORT=9333 node scripts/verify-thinking-collapse-flicker.mjs
//
// 在真实 renderer 里挂一棵真 MessageTimeline（Virtuoso 虚拟化），展开多个思考块，
// 分别从「贴底」和「中段」点「收起全部思考过程」，逐帧记 scrollTop / scrollHeight / 参考行的视口位置。
// 断言：视口里那几行只能单向让位，不许先被推下去再弹回来——弹回来就是用户报的上下高度闪烁。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

/** 允许的像素抖动：布局取整而已，不是位移 */
const TOLERANCE = 4;

const expression = `(async () => {
  if (document.visibilityState !== 'visible') throw new Error('Bring the dev Electron window to the foreground before running this layout test.');
  const resources = performance.getEntriesByType('resource').map(e => e.name);
  const { default: React } = await import(resources.find(u => u.includes('/react.js?')));
  const { default: ReactDOM } = await import(resources.find(u => u.includes('/react-dom_client.js?')));
  const { MessageTimeline } = await import('/components/chat/MessageTimeline.tsx');
  const { buildTimeline } = await import('/stores/sessions/timeline.ts');
  // 关掉过程折叠，否则思考块会被收进「N thinking steps」汇总行里点不到
  window.__stores.settings.setState({
    collapseCompletedActivity: false, collapseLiveActivity: false,
    compactReadOnlyTools: false, autoCollapseTurns: false, expandLiveReasoning: true,
  });
  const THINK = Array.from({ length: 14 }, (_, i) => 'line ' + i + ' of the thinking block.').join('\\n');
  const messages = [];
  for (let turn = 0; turn < 6; turn++) {
    messages.push({ role: 'user', content: [{ type: 'text', text: 'question ' + turn }] });
    messages.push({ role: 'assistant', content: [
      { type: 'thinking', text: 'turn' + turn + '\\n' + THINK },
      { type: 'toolCall', id: 'c' + turn, name: 'bash', arguments: { command: 'echo ' + turn } },
    ], stopReason: 'toolUse' });
    messages.push({ role: 'toolResult', toolCallId: 'c' + turn, toolName: 'bash', isError: false, content: [{ type: 'text', text: 'ok ' + turn }] });
    messages.push({ role: 'assistant', content: [{ type: 'text', text: 'answer ' + turn }], stopReason: 'stop' });
  }
  const items = buildTimeline(messages, false);
  const frame = () => new Promise(r => requestAnimationFrame(r));
  const frames = async n => { for (let i = 0; i < n; i++) await frame(); };

  const run = async (label, place) => {
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;z-index:2147483647;width:900px;height:720px;display:flex;flex-direction:column;background:#fff';
    document.body.append(host);
    const root = ReactDOM.createRoot(host);
    try {
      root.render(React.createElement(MessageTimeline, { items, busy: false, running: false, emptyTitle: 'flicker', virtualize: true }));
      await frames(30);
      const scroller = host.querySelector('[data-virtuoso-scroller]');
      scroller.scrollTop = scroller.scrollHeight;
      await frames(6);
      for (let guard = 0; guard < 14; guard++) {
        const collapsed = [...host.querySelectorAll('[data-enso="thinking"]')]
          .filter(r => !r.querySelector('[data-enso="thinking-collapse"]'))
          .map(r => r.querySelector(':scope > button'));
        if (!collapsed.length) break;
        collapsed[0].click();
        await frames(5);
      }
      scroller.scrollTop = place === 'bottom' ? scroller.scrollHeight : place;
      await frames(14);
      const view = scroller.getBoundingClientRect();
      const btns = [...host.querySelectorAll('[data-enso="thinking-collapse-all"]')];
      const target = btns.find(b => { const r = b.getBoundingClientRect(); return r.bottom > view.top + 20 && r.top < view.bottom - 20; }) ?? btns[0];
      if (!target) throw new Error(label + ': no collapse-all button');
      // 参考行：视口里第一条 data-nav-key。它不该先被推下去再弹回来
      const ref = [...host.querySelectorAll('[data-nav-key]')].find(r => { const b = r.getBoundingClientRect(); return b.top >= view.top && b.top < view.bottom; });
      const refKey = ref && ref.getAttribute('data-nav-key');
      const offsetOf = el => {
        try { return el && el.isConnected ? Math.round(el.getBoundingClientRect().top - scroller.getBoundingClientRect().top) : null; }
        catch { return null; }
      };
      const samples = [];
      let live = true;
      const sampler = () => {
        if (!live) return;
        samples.push({
          st: Math.round(scroller.scrollTop),
          sh: scroller.scrollHeight,
          ref: refKey ? offsetOf(host.querySelector('[data-nav-key="' + refKey.replace(/"/g, '') + '"]')) : null,
        });
        requestAnimationFrame(sampler);
      };
      requestAnimationFrame(sampler);
      await frame();
      target.click();
      await frames(24);
      live = false;
      return { label, expanded: btns.length, refKey, samples };
    } finally { root.unmount(); host.remove(); }
  };

  return [await run('at-bottom', 'bottom'), await run('mid-scroll', 1400)];
})()`;

const output = execFileSync(
  process.execPath,
  ['.agents/skills/enso-cdp/scripts/cdp.mjs', 'eval', expression],
  { encoding: 'utf8', timeout: 60_000 }
);
const results = JSON.parse(output);

/** 参考行的视口位置序列：去掉连续重复后看有没有回头路 */
function reversals(samples) {
  const trail = [];
  for (const sample of samples) {
    if (sample.ref === null) continue;
    if (
      trail[trail.length - 1] === undefined ||
      Math.abs(trail[trail.length - 1] - sample.ref) > TOLERANCE
    ) {
      trail.push(sample.ref);
    }
  }
  const out = [];
  for (let i = 2; i < trail.length; i++) {
    const first = trail[i - 1] - trail[i - 2];
    const second = trail[i] - trail[i - 1];
    if (first * second < 0) out.push(trail.slice(Math.max(0, i - 2), i + 1));
  }
  return { trail, reversals: out };
}

for (const result of results) {
  const { trail, reversals: backtracks } = reversals(result.samples);
  console.log(`${result.label}: 展开 ${result.expanded} 个思考块，参考行 ${result.refKey}`);
  console.log(`  视口位置轨迹: ${trail.join(' → ')}`);
  console.log(`  scrollHeight: ${[...new Set(result.samples.map((s) => s.sh))].join(' → ')}`);
  console.table(result.samples.slice(0, 8));
  assert.deepEqual(
    backtracks,
    [],
    `${result.label}: 参考行先被推开又弹回来，就是高度闪烁: ${JSON.stringify(backtracks)}`
  );
  assert.ok(trail.length >= 2, `${result.label}: 没量到折叠后的位置变化`);
}
console.log('OK：折叠只单向让位，没有回弹');
