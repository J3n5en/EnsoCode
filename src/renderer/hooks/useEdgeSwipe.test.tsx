// @vitest-environment jsdom
import { useMotionValue } from 'framer-motion';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it } from 'vitest';
import { useEdgeSwipe } from './useEdgeSwipe';

/*
 * 回归：侧栏抽屉里的会话列表滑不动。
 * 抽屉打开时任何触摸都是「往回滑关抽屉」的候选，手势待定期间不能拦默认动作：
 * Chrome 只要看到某条 touchmove 被 preventDefault，整条手势就不再滚动，
 * 第一帧略斜的正常竖滑会把滚动判死。认领之后才拦，捏住横向手势。
 */

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  document.body.innerHTML = '';
});

type TouchPoint = { clientX: number; clientY: number };

/** jsdom 没有 TouchEvent/Touch：造一个带 touches 的可取消事件 */
function touchEvent(type: string, points: TouchPoint[], time = 0): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'touches', { value: points });
  Object.defineProperty(event, 'timeStamp', { value: time });
  return event;
}

async function mountSwipe(options: { leftOpen: boolean; onSettle?: () => void }) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  function Host() {
    const leftProgress = useMotionValue(0);
    const rightProgress = useMotionValue(0);
    useEdgeSwipe({
      enabled: true,
      leftOpen: options.leftOpen,
      rightOpen: false,
      canOpenRight: false,
      leftWidth: 320,
      leftProgress,
      rightProgress,
      onSettle: () => options.onSettle?.(),
    });
    return null;
  }
  await act(async () => root.render(<Host />));
  cleanups.push(() => act(() => root.unmount()));
  return {
    start: (point: TouchPoint, time = 0) =>
      window.dispatchEvent(touchEvent('touchstart', [point], time)),
    move: (point: TouchPoint, time = 1) => {
      const event = touchEvent('touchmove', [point], time);
      window.dispatchEvent(event);
      return event;
    },
    end: (point: TouchPoint, time = 2) =>
      window.dispatchEvent(touchEvent('touchend', [point], time)),
  };
}

it('抽屉打开时，第一帧略斜的竖滑不被拦，交给页面滚动', async () => {
  const swipe = await mountSwipe({ leftOpen: true });
  await act(async () => swipe.start({ clientX: 100, clientY: 400 }));

  // 真实手指的第一帧：|dx| 勉强压过 |dy|，手势仍是待定
  const first = await act(async () => swipe.move({ clientX: 103, clientY: 398 }));
  expect(first.defaultPrevented).toBe(false);

  // 用户其实在竖滑：收手放行
  const vertical = await act(async () => swipe.move({ clientX: 104, clientY: 380 }));
  expect(vertical.defaultPrevented).toBe(false);
});

it('左缘横滑仍被认领：认领后拦默认动作并开抽屉', async () => {
  let settled = 0;
  const swipe = await mountSwipe({ leftOpen: false, onSettle: () => (settled += 1) });
  await act(async () => swipe.start({ clientX: 8, clientY: 400 }));

  const first = await act(async () => swipe.move({ clientX: 12, clientY: 401 }));
  expect(first.defaultPrevented).toBe(false);

  // 越过 5px 认领阈值：从这里开始拦，页面内的横向滚动不再抢先
  const claimed = await act(async () => swipe.move({ clientX: 30, clientY: 402 }));
  expect(claimed.defaultPrevented).toBe(true);

  // 慢速滑过一半：按进度决定开
  await act(async () => swipe.move({ clientX: 200, clientY: 402 }, 400));
  const held = await act(async () => swipe.move({ clientX: 250, clientY: 402 }, 800));
  expect(held.defaultPrevented).toBe(true);
  await act(async () => swipe.end({ clientX: 250, clientY: 402 }, 1200));
  expect(settled).toBe(1);
});
