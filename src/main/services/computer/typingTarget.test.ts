import { describe, expect, it, vi } from 'vitest';
import { type FocusProbe, isTypingTarget } from './typingTarget';

const BOX = { x: 100, y: 200, width: 300, height: 24 };
const INSIDE = { x: 150, y: 210 };
const OUTSIDE = { x: 150, y: 400 };

function ask(
  probe: Partial<FocusProbe>,
  { bundleId = 'com.apple.Safari', point = INSIDE, beam = false } = {}
) {
  const textCursor = vi.fn(() => beam);
  return {
    result: isTypingTarget({
      probe: { field: null, manualSettable: false, ...probe },
      bundleId,
      point,
      textCursor,
    }),
    textCursor,
  };
}

const field = (role: string, writable = true, bounds: typeof BOX | null = BOX) => ({
  field: { role, writable, ...(bounds ? { bounds } : {}) },
});

describe('isTypingTarget', () => {
  it.each(['AXTextField', 'AXTextArea', 'AXComboBox'])('点进可写的 %s', (role) => {
    expect(ask(field(role)).result).toBe(true);
  });

  it.each([
    ['只读输入框', 'AXTextField', false],
    ['只读多行文字', 'AXTextArea', false],
    ['可选中的说明文字', 'AXStaticText', false],
    ['复选框也报告可写', 'AXCheckBox', true],
    ['按钮', 'AXButton', false],
  ])('%s 不算', (_name, role, writable) => {
    expect(ask(field(role, writable), { beam: true }).result).toBe(false);
  });

  it('点的是别处、焦点还留在原来的输入框里，不算', () => {
    expect(ask(field('AXTextField'), { point: OUTSIDE }).result).toBe(false);
  });

  it('光标处只有一小格的输入框（网页终端），靠 I 形光标认', () => {
    const tiny = { x: 10, y: 10, width: 10, height: 18 };
    expect(ask(field('AXTextField', true, tiny), { beam: true }).result).toBe(true);
    expect(ask(field('AXTextField', true, tiny), { beam: false }).result).toBe(false);
  });

  it('读不到位置时不猜', () => {
    expect(ask(field('AXTextField', true, null)).result).toBe(false);
  });

  it('Chrome 和 Electron 不给焦点时看光标', () => {
    const chrome = { bundleId: 'com.google.Chrome' };
    expect(ask({}, { ...chrome, beam: true }).result).toBe(true);
    expect(ask({}, { ...chrome, beam: false }).result).toBe(false);
    const electron = { bundleId: 'com.example.any-electron-app' };
    expect(ask({ manualSettable: true }, { ...electron, beam: true }).result).toBe(true);
    expect(ask({ manualSettable: true }, { ...electron, beam: false }).result).toBe(false);
  });

  it('其它应用没有焦点就不提示，也不去读光标', () => {
    const { result, textCursor } = ask({}, { beam: true });
    expect(result).toBe(false);
    expect(textCursor).not.toHaveBeenCalled();
  });

  it('终端的文字区不报告可写，按应用放行', () => {
    const terminal = { bundleId: 'com.apple.Terminal' };
    expect(ask(field('AXTextArea', false), terminal).result).toBe(true);
    expect(ask(field('AXTextArea', false), { ...terminal, point: OUTSIDE }).result).toBe(false);
    expect(ask(field('AXButton', false), terminal).result).toBe(false);
  });
});
