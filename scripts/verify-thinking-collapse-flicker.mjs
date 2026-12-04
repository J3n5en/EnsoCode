// 「收起全部思考过程」高度闪烁验收。先在隔离 dev 实例里跑起来（临时 userData、拒绝 9222）：
//
//   ENSO_USER_DATA_DIR=/tmp/enso-x ENSO_CDP_PORT=9333 pnpm dev
//   ENSO_CDP_PORT=9333 node scripts/verify-thinking-collapse-flicker.mjs
//
// 在真实 renderer 里挂一棵真 MessageTimeline（Virtuoso 虚拟化），展开多个思考块，
// 分别从「贴底」和「中段」点「收起全部思考过程」，逐帧记 scrollTop / scrollHeight / 参考行的视口位置。
// 断言：视口里那几行只能单向让位，不许先被推下去再弹回来——弹回来就是用户报的上下高度闪烁。
// 另跑一次长思考块底部单条收起（行头已在视口上方）：行头要一次拉回视口，不许来回跳。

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
      // 中段要先发滚轮：没有用户滚动意图的离底会被时间线当成内容收缩拉回底部
      if (place !== 'bottom') scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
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

  // 长思考块底部单条收起：行头在视口上方、下面还有大段内容，收起后行头该一次回到视口顶部
  const runLongBlock = async () => {
    const LONG = Array.from({ length: 160 }, (_, i) => 'long line ' + i + ' of the thinking block.').join('\\n');
    const longMessages = [];
    for (let turn = 0; turn < 8; turn++) {
      longMessages.push({ role: 'user', content: [{ type: 'text', text: 'question ' + turn }] });
      const content = turn === 2 ? [{ type: 'thinking', text: 'long\\n' + LONG }] : [];
      content.push({ type: 'text', text: Array.from({ length: 12 }, (_, i) => 'answer ' + turn + ' paragraph ' + i).join('\\n\\n') });
      longMessages.push({ role: 'assistant', content, stopReason: 'stop' });
    }
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;z-index:2147483647;width:900px;height:720px;display:flex;flex-direction:column;background:#fff';
    document.body.append(host);
    const root = ReactDOM.createRoot(host);
    try {
      root.render(React.createElement(MessageTimeline, { items: buildTimeline(longMessages, false), busy: false, running: false, emptyTitle: 'flicker', virtualize: true }));
      // 等挂载时 1.2s 的贴底循环跑完，否则下面往上翻会被它拉回底部
      await frames(90);
      const scroller = host.querySelector('[data-virtuoso-scroller]');
      // 先发一次滚轮：没有用户滚动意图的离底会被时间线当成内容收缩拉回底部
      const userScroll = top => { scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true })); scroller.scrollTop = top; };
      userScroll(0);
      await frames(10);
      const findRow = () => host.querySelector('[data-enso="thinking"]');
      for (let guard = 0; guard < 20 && !findRow(); guard++) { userScroll(scroller.scrollTop + 400); await frames(4); }
      const row = findRow();
      if (!row) throw new Error('long-block: thinking row not rendered');
      row.querySelector(':scope > button').click();
      await frames(10);
      const view = () => scroller.getBoundingClientRect();
      const bottomBtn = () => host.querySelector('[data-enso="thinking-collapse"]');
      if (!bottomBtn()) throw new Error('long-block: no bottom collapse button');
      // 把底部收起按钮摆到视口中部，此时行头远在视口上方
      for (let i = 0; i < 4; i++) {
        userScroll(scroller.scrollTop + bottomBtn().getBoundingClientRect().top - view().top - 360);
        await frames(6);
      }
      const head = () => { const r = findRow(); return r && r.querySelector(':scope > button'); };
      const headOffset = () => { const h = head(); return h ? Math.round(h.getBoundingClientRect().top - view().top) : null; };
      const before = headOffset();
      if (before === null || before > -200) throw new Error('long-block: head should start well above the viewport, got ' + before);
      const samples = [];
      let live = true;
      const sampler = () => {
        if (!live) return;
        samples.push({ st: Math.round(scroller.scrollTop), sh: scroller.scrollHeight, ref: headOffset() });
        requestAnimationFrame(sampler);
      };
      requestAnimationFrame(sampler);
      await frame();
      bottomBtn().click();
      await frames(30);
      live = false;
      return { label: 'long-block', expanded: 1, refKey: 'thinking head', samples, final: headOffset(), clientHeight: scroller.clientHeight };
    } finally { root.unmount(); host.remove(); }
  };

  return [await run('at-bottom', 'bottom'), await run('mid-scroll', 1400), await runLongBlock()];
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
  // 参考行原地不动（中段收起下方的块）也是对的，只要求确实量到了
  assert.ok(
    result.samples.filter((s) => s.ref !== null).length >= 2,
    `${result.label}: 没量到参考行的位置`
  );
  if (result.final !== undefined) {
    console.log(`  收起后行头视口位置: ${result.final}`);
    assert.ok(
      result.final !== null && result.final >= 0 && result.final < result.clientHeight,
      `${result.label}: 收起后行头不在视口里: ${result.final}`
    );
  }
}
console.log('OK：折叠只单向让位，没有回弹');
