// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { expandFrame, readArea, readSafeArea } from './screenSafeArea';

const rect = (x: number, y: number, right: number, bottom: number) =>
  new DOMRect(x, y, right - x, bottom - y);

/** 手机页面：#frames 避开安全区，界面在里面的 iframe */
function shell() {
  document.body.innerHTML = '<div id="frames"><iframe class="main"></iframe></div>';
  return {
    frames: document.getElementById('frames') as HTMLElement,
    frame: document.querySelector('iframe') as HTMLIFrameElement,
  };
}

afterEach(() => {
  document.body.innerHTML = '';
  document.head.innerHTML = '';
  document.documentElement.className = '';
  vi.restoreAllMocks();
});

describe('screen safe area', () => {
  it('reads the notch and home bar as the gap between the shell box and the frame', () => {
    const { frames, frame } = shell();
    vi.spyOn(frames, 'getBoundingClientRect').mockReturnValue(rect(0, 62, 440, 922));
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 440, 956));
    expect(readSafeArea(frame)).toEqual({ top: 62, right: 0, bottom: 34, left: 0 });
  });

  it('reports no insets when the frame could not grow, as on an unknown shell', () => {
    const { frames, frame } = shell();
    vi.spyOn(frames, 'getBoundingClientRect').mockReturnValue(rect(0, 62, 440, 922));
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(rect(0, 62, 440, 922));
    expect(readSafeArea(frame)).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
    expect(readSafeArea(null)).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
  });

  it('does not take the space above the keyboard for the full screen', () => {
    const { frame } = shell();
    const view = (width: number, height: number) => {
      vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width);
      vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(height);
    };
    view(440, 956);
    const portrait = readArea(frame, null);
    expect(portrait.size).toEqual({ width: 440, height: 956 });
    document.documentElement.classList.add('kb-open');
    view(440, 574);
    const typing = readArea(frame, portrait);
    expect(typing.size).toEqual({ width: 440, height: 956 });
    // 键盘开着时旋转：新的整屏高度还量不到
    view(956, 264);
    const rotated = readArea(frame, typing);
    expect(rotated.size).toBeNull();
    document.documentElement.classList.remove('kb-open');
    view(956, 440);
    expect(readArea(frame, rotated).size).toEqual({ width: 956, height: 440 });
  });

  it('grows only this frame and gives the space back afterwards', () => {
    const { frame } = shell();
    const undo = expandFrame(frame);
    expect(frame.className).not.toBe('main');
    undo();
    expect(frame.className).toBe('main');
  });

  it('reads --enso-safe-* insets when immersive shell already expands #frames to full screen', () => {
    const { frames, frame } = shell();
    vi.spyOn(frames, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 412, 915));
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 412, 915));
    const doc = frame.contentDocument ?? document;
    doc.documentElement.style.setProperty('--enso-safe-top', '44px');
    doc.documentElement.style.setProperty('--enso-safe-bottom', '24px');
    expect(readSafeArea(frame)).toEqual({ top: 44, right: 0, bottom: 24, left: 0 });
    doc.documentElement.style.removeProperty('--enso-safe-top');
    doc.documentElement.style.removeProperty('--enso-safe-bottom');
  });

  it('leaves frames of other pages alone', () => {
    document.body.innerHTML = '<div><iframe class="embed"></iframe></div>';
    const frame = document.querySelector('iframe') as HTMLIFrameElement;
    expandFrame(frame);
    expect(frame.className).toBe('embed');
    expect(document.head.children).toHaveLength(0);
  });
});
