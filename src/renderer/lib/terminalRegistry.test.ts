import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const xtermHarness = vi.hoisted(() => ({
  initialOptions: [] as Array<{ fontFamily?: string; [key: string]: unknown }>,
  instances: [] as Array<{ options: { fontFamily?: string; [key: string]: unknown } }>,
  keyHandlers: [] as Array<(event: KeyboardEvent) => boolean>,
}));

const clipboard = vi.hoisted(() => ({
  writeText: vi.fn(async () => {}),
  readText: vi.fn(async () => ''),
}));

vi.mock('@xterm/xterm', () => {
  class MockTerminal {
    options: { fontFamily?: string; [key: string]: unknown };
    unicode = { activeVersion: '' };
    parser = { registerOscHandler: vi.fn() };

    constructor(options: { fontFamily?: string; [key: string]: unknown } = {}) {
      this.options = { ...options };
      xtermHarness.initialOptions.push(options);
      xtermHarness.instances.push(this);
    }

    loadAddon = vi.fn();
    open = vi.fn();
    write = vi.fn();
    dispose = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));
    onTitleChange = vi.fn(() => ({ dispose: vi.fn() }));
    onSelectionChange = vi.fn(() => ({ dispose: vi.fn() }));
    attachCustomKeyEventHandler = vi.fn((handler: (event: KeyboardEvent) => boolean) => {
      xtermHarness.keyHandlers.push(handler);
    });
    getSelection = vi.fn(() => '');
    hasSelection = vi.fn(() => false);
    clearSelection = vi.fn();
    selectAll = vi.fn();
    clear = vi.fn();
    paste = vi.fn();
    focus = vi.fn();
  }

  return { Terminal: MockTerminal };
});

vi.mock('@xterm/addon-fit', () => ({ FitAddon: createAddonMock() }));
vi.mock('@xterm/addon-search', () => ({ SearchAddon: createAddonMock() }));
vi.mock('@xterm/addon-unicode11', () => ({ Unicode11Addon: createAddonMock() }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: createAddonMock() }));
vi.mock('@/lib/terminalTitle', () => ({ tabTitleFromTerminal: vi.fn(() => '') }));

function createAddonMock() {
  return vi.fn(function MockAddon() {
    return new Proxy(
      {},
      {
        get: (_target, property) => (property === 'then' ? undefined : vi.fn()),
      }
    );
  });
}

const registeredIds: string[] = [];
let releaseTerminal: ((termId: string) => void) | undefined;

async function loadTerminalRegistry() {
  vi.resetModules();
  const registry = await import('./terminalRegistry');
  releaseTerminal = (await import('./terminalInstances')).releaseTerminal;
  return registry;
}

function installRendererGlobals() {
  const { document, window } = parseHTML('<html><body></body></html>');
  Object.assign(window, {
    electronAPI: {
      terminal: {
        onData: vi.fn(() => vi.fn()),
        onExit: vi.fn(() => vi.fn()),
      },
    },
  });
  vi.stubGlobal('document', document);
  vi.stubGlobal('window', window);
  vi.stubGlobal('navigator', { clipboard });
}

function keyEvent(init: Partial<KeyboardEvent> = {}) {
  const preventDefault = vi.fn();
  const event = {
    type: 'keydown',
    key: '',
    code: '',
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault,
    ...init,
  } as unknown as KeyboardEvent;
  return { event, preventDefault };
}

describe('terminalRegistry font fallback', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    clipboard.writeText.mockReset().mockResolvedValue(undefined);
    clipboard.readText.mockReset().mockResolvedValue('');
    xtermHarness.initialOptions.length = 0;
    xtermHarness.instances.length = 0;
    xtermHarness.keyHandlers.length = 0;
    registeredIds.length = 0;
    releaseTerminal = undefined;
    installRendererGlobals();
  });

  afterEach(() => {
    for (const termId of registeredIds) releaseTerminal?.(termId);
    vi.unstubAllGlobals();
  });

  it('创建 xterm 时保留用户选择的文字字体并加上符号字体回退', async () => {
    const { acquireTerminal } = await loadTerminalRegistry();
    const termId = 'font-fallback-create';
    const userFontFamily = '"Fira Code"';
    registeredIds.push(termId);

    acquireTerminal(termId, { fontFamily: userFontFamily, fontSize: 14 });

    expect(xtermHarness.initialOptions).toHaveLength(1);
    expect(xtermHarness.initialOptions[0]?.fontFamily).toBe(
      `"Enso Nerd Symbols", ${userFontFamily}`
    );
  });

  it('更新已有 xterm 的字体时保留新选择的文字字体并加上符号字体回退', async () => {
    const { acquireTerminal, updateTerminalAppearance } = await loadTerminalRegistry();
    const termId = 'font-fallback-update';
    const initialFontFamily = '"Fira Code"';
    const updatedFontFamily = '"JetBrains Mono"';
    registeredIds.push(termId);
    const instance = acquireTerminal(termId, { fontFamily: initialFontFamily, fontSize: 14 });

    updateTerminalAppearance({}, updatedFontFamily, 16);

    expect(xtermHarness.instances).toHaveLength(1);
    expect(xtermHarness.instances[0]).toBe(instance.term);
    expect(instance.term.options.fontFamily).toBe(`"Enso Nerd Symbols", ${updatedFontFamily}`);
  });

  // 设置页有终端字重的选项与预览，但之前从没传给 xterm，改了不生效
  it('创建 xterm 时带上设置里的常规与粗体字重', async () => {
    const { acquireTerminal } = await loadTerminalRegistry();
    const termId = 'font-weight-create';
    registeredIds.push(termId);

    acquireTerminal(termId, {
      fontFamily: '"Fira Code"',
      fontSize: 14,
      fontWeight: '300',
      fontWeightBold: '700',
    });

    expect(xtermHarness.initialOptions[0]?.fontWeight).toBe('300');
    expect(xtermHarness.initialOptions[0]?.fontWeightBold).toBe('700');
  });

  it('改终端字重后已打开的 xterm 立即跟着变', async () => {
    const { acquireTerminal, updateTerminalAppearance } = await loadTerminalRegistry();
    const termId = 'font-weight-update';
    registeredIds.push(termId);
    const instance = acquireTerminal(termId, { fontFamily: '"Fira Code"', fontSize: 14 });

    updateTerminalAppearance({}, '"Fira Code"', 14, '200', 'bold');

    expect(instance.term.options.fontWeight).toBe('200');
    expect(instance.term.options.fontWeightBold).toBe('bold');
  });
});

describe('terminalRegistry clipboard shortcuts', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    clipboard.writeText.mockReset().mockResolvedValue(undefined);
    clipboard.readText.mockReset().mockResolvedValue('');
    xtermHarness.initialOptions.length = 0;
    xtermHarness.instances.length = 0;
    xtermHarness.keyHandlers.length = 0;
    registeredIds.length = 0;
    releaseTerminal = undefined;
    installRendererGlobals();
  });

  afterEach(() => {
    for (const termId of registeredIds) releaseTerminal?.(termId);
    vi.unstubAllGlobals();
  });

  async function acquireForTest(termId: string) {
    const { acquireTerminal } = await loadTerminalRegistry();
    registeredIds.push(termId);
    const instance = acquireTerminal(termId, { fontFamily: '"Fira Code"', fontSize: 14 });
    expect(xtermHarness.keyHandlers).toHaveLength(1);
    return { instance, handler: xtermHarness.keyHandlers[0]! };
  }

  it('Ctrl/Cmd+Shift+C 复制原始选区，Ctrl+C 仍交给 xterm 发 SIGINT', async () => {
    const { instance, handler } = await acquireForTest('shortcut-copy');
    vi.mocked(instance.term.getSelection).mockReturnValue('  hello \n');

    const ctrlCopy = keyEvent({ key: 'C', ctrlKey: true, shiftKey: true });
    expect(handler(ctrlCopy.event)).toBe(false);
    expect(ctrlCopy.preventDefault).toHaveBeenCalledTimes(1);
    expect(clipboard.writeText).toHaveBeenCalledWith('  hello \n');

    clipboard.writeText.mockClear();
    const metaCopy = keyEvent({ key: 'c', metaKey: true, shiftKey: true });
    expect(handler(metaCopy.event)).toBe(false);
    expect(clipboard.writeText).toHaveBeenCalledWith('  hello \n');

    clipboard.writeText.mockClear();
    const sigint = keyEvent({ key: 'c', ctrlKey: true });
    expect(handler(sigint.event)).toBe(true);
    expect(sigint.preventDefault).not.toHaveBeenCalled();
    expect(clipboard.writeText).not.toHaveBeenCalled();
  });

  it('Ctrl/Cmd+Shift+V 读取剪贴板并粘贴，空剪贴板与读取失败不崩', async () => {
    const { instance, handler } = await acquireForTest('shortcut-paste');
    clipboard.readText.mockResolvedValue('echo hi\n');

    const paste = keyEvent({ key: 'V', ctrlKey: true, shiftKey: true });
    expect(handler(paste.event)).toBe(false);
    expect(paste.preventDefault).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(instance.term.paste).toHaveBeenCalledWith('echo hi\n'));

    vi.mocked(instance.term.paste).mockClear();
    clipboard.readText.mockResolvedValue('');
    expect(handler(keyEvent({ key: 'v', metaKey: true, shiftKey: true }).event)).toBe(false);
    await Promise.resolve();
    expect(instance.term.paste).not.toHaveBeenCalled();

    clipboard.readText.mockRejectedValue(new Error('clipboard denied'));
    expect(handler(keyEvent({ key: 'v', ctrlKey: true, shiftKey: true }).event)).toBe(false);
    await Promise.resolve();
    expect(instance.term.paste).not.toHaveBeenCalled();
  });

  it('IME 或非拉丁布局下按物理键位识别，且不误触布局别名键', async () => {
    const { instance, handler } = await acquireForTest('shortcut-ime');
    vi.mocked(instance.term.getSelection).mockReturnValue('  selected');

    const imeCopy = keyEvent({ key: 'Process', code: 'KeyC', ctrlKey: true, shiftKey: true });
    expect(handler(imeCopy.event)).toBe(false);
    expect(clipboard.writeText).toHaveBeenCalledWith('  selected');

    clipboard.readText.mockResolvedValue('pasted');
    const cyrillicPaste = keyEvent({ key: 'м', code: 'KeyV', ctrlKey: true, shiftKey: true });
    expect(handler(cyrillicPaste.event)).toBe(false);
    await vi.waitFor(() => expect(instance.term.paste).toHaveBeenCalledWith('pasted'));

    clipboard.writeText.mockClear();
    const layoutAlias = keyEvent({ key: 'j', code: 'KeyC', ctrlKey: true, shiftKey: true });
    expect(handler(layoutAlias.event)).toBe(true);
    expect(clipboard.writeText).not.toHaveBeenCalled();
  });
});
