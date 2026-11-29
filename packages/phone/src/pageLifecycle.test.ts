import { describe, expect, it, vi } from 'vitest';
import { attachPageLifecycle } from './pageLifecycle';

describe('attachPageLifecycle', () => {
  it('合并同窗口内的 visibilitychange / focus / enso:foreground，并允许 online 升级穿透', () => {
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), {
      visibilityState: 'visible' as DocumentVisibilityState,
    });
    let clock = 1_000;
    const fg: [string, string][] = [];
    const bg: string[] = [];
    const hides: boolean[] = [];

    const stop = attachPageLifecycle(
      {
        onForeground: (reason, source) => fg.push([reason, source]),
        onBackground: (source) => bg.push(source),
        onPageHide: (persisted) => hides.push(persisted),
      },
      { win: win as unknown as Window, doc: doc as unknown as Document, now: () => clock }
    );

    // 同一时刻连续来三条前台事件，只触发一次
    doc.dispatchEvent(new Event('visibilitychange'));
    clock += 10;
    win.dispatchEvent(new Event('focus'));
    clock += 10;
    win.dispatchEvent(new Event('enso:foreground'));
    expect(fg).toEqual([['visibility', 'visible']]);

    // online 属于更强理由，不被刚才的 visibility 吞掉
    clock += 10;
    win.dispatchEvent(new Event('online'));
    expect(fg).toEqual([
      ['visibility', 'visible'],
      ['online', 'online'],
    ]);

    // 超过去重窗口后再触发前台事件正常派发
    clock += 200;
    win.dispatchEvent(new Event('enso:foreground'));
    expect(fg).toHaveLength(3);

    // 后台事件同样合并
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    clock += 20;
    win.dispatchEvent(new Event('enso:background'));
    expect(bg).toEqual(['hidden']);

    // pagehide 仍通知 onPageHide 以便决定是否发 rpc-bye
    const hideEvent = Object.assign(new Event('pagehide'), { persisted: false });
    win.dispatchEvent(hideEvent);
    expect(hides).toEqual([false]);

    // 卸载后不再响应任何事件
    stop();
    clock += 500;
    win.dispatchEvent(new Event('enso:foreground'));
    expect(fg).toHaveLength(3);
  });

  it('页面隐藏时忽略 online / focus 事件', () => {
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), {
      visibilityState: 'hidden' as DocumentVisibilityState,
    });
    const onForeground = vi.fn();
    const stop = attachPageLifecycle(
      { onForeground, onBackground: vi.fn() },
      { win: win as unknown as Window, doc: doc as unknown as Document }
    );
    win.dispatchEvent(new Event('online'));
    win.dispatchEvent(new Event('focus'));
    expect(onForeground).not.toHaveBeenCalled();
    stop();
  });

  it('窗口内 前台→后台→前台 快速切换时，最后一次方向照常派发', () => {
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), {
      visibilityState: 'visible' as DocumentVisibilityState,
    });
    let clock = 1_000;
    const events: string[] = [];
    const stop = attachPageLifecycle(
      {
        onForeground: () => events.push('fg'),
        onBackground: () => events.push('bg'),
      },
      { win: win as unknown as Window, doc: doc as unknown as Document, now: () => clock }
    );
    doc.dispatchEvent(new Event('visibilitychange'));
    clock += 30;
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    clock += 30;
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    clock += 30;
    doc.visibilityState = 'hidden';
    win.dispatchEvent(new Event('enso:background'));
    expect(events).toEqual(['fg', 'bg', 'fg', 'bg']);
    stop();
  });
});
