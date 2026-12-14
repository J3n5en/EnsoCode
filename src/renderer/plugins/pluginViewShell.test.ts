import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { viewSessionPush, viewThemePush } from './viewBridge';

const SHELL_HTML = readFileSync(new URL('../public/plugin-view.html', import.meta.url), 'utf8');

interface FakeElement {
  tag: string;
  attrs: Record<string, string>;
  src: string;
  srcdoc: string;
  textContent: string;
  contentWindow: { postMessage: ReturnType<typeof vi.fn> } | null;
  setAttribute(name: string, value: string): void;
  remove(): void;
}

/** 跑外层壳脚本（第二段 script）：记录它建了哪些元素、往内层转发了什么 */
function bootOuterShell(origin = 'null') {
  const script = SHELL_HTML.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)?.[1];
  if (!script) throw new Error('找不到外层壳脚本');
  const body: FakeElement[] = [];
  const head: FakeElement[] = [];
  const make = (tag: string): FakeElement => ({
    tag,
    attrs: {},
    src: '',
    srcdoc: '',
    textContent: '',
    contentWindow: tag === 'iframe' ? { postMessage: vi.fn() } : null,
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
    remove() {
      for (const list of [body, head]) {
        const at = list.indexOf(this);
        if (at >= 0) list.splice(at, 1);
      }
      this.contentWindow = null;
    },
  });
  const listeners: ((event: unknown) => void)[] = [];
  const parent = { postMessage: vi.fn() };
  const bridge = make('script');
  bridge.textContent = '/* bridge */';
  const documentElement = { style: { colorScheme: '' } };
  const document = {
    documentElement,
    getElementById: (id: string) => (id === 'enso-view-bridge' ? bridge : null),
    createElement: make,
    body: { append: (el: FakeElement) => body.push(el) },
    head: { append: (el: FakeElement) => head.push(el) },
  };
  const window = {
    parent,
    location: { origin },
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      if (type === 'message') listeners.push(listener);
    },
  };
  runInContext(script, createContext({ window, document, location: window.location, URL, String }));
  const inner = body[0];
  if (!inner) throw new Error('壳页面没有建内层页面');
  const dispatch = (event: unknown) => {
    for (const listener of listeners) listener(event);
  };
  const port = { close: vi.fn() };
  return {
    body,
    head,
    documentElement,
    inner,
    innerWindow: inner.contentWindow,
    parent,
    init(data: Record<string, unknown>) {
      dispatch({ source: parent, data: { type: 'enso-view-init', ...data }, ports: [port] });
    },
    pushShellTheme(theme: 'light' | 'dark') {
      dispatch({ source: parent, data: { type: 'enso-shell-theme', theme } });
    },
    port,
  };
}

describe('壳页面', () => {
  const cspOf = (html: string) =>
    html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]*)"/)?.[1] ?? '';

  it('壳页面自身的 CSP 允许 http(s) 子 frame', () => {
    expect(cspOf(SHELL_HTML)).toContain('frame-src about: http: https:');
  });

  it('内层插件页面的 CSP 默认全禁，不能建任何 frame', () => {
    const shell = bootOuterShell();
    const csp = cspOf(shell.inner.srcdoc);
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toMatch(/frame-src|child-src/);
    expect(csp).not.toMatch(/https?:|\*/);
    expect(shell.inner.attrs.sandbox).toBe('allow-scripts');
  });

  it('entry 页面：初始化照旧转发给内层沙箱，壳页面收紧回只许 about: 子 frame', () => {
    const shell = bootOuterShell();
    shell.init({ html: '<p>x</p>' });
    expect(shell.body).toEqual([shell.inner]);
    expect(shell.innerWindow?.postMessage).toHaveBeenCalledWith(
      { type: 'enso-view-init', html: '<p>x</p>' },
      '*',
      [shell.port]
    );
    expect(shell.head.map((meta) => meta.attrs.content)).toEqual(['frame-src about:']);
  });

  it('embed 页面：只渲染一个外部 iframe，不创建插件页面', () => {
    const shell = bootOuterShell();
    const url = 'http://127.0.0.1:6080/vnc.html?autoconnect=1&resize=scale';
    shell.init({ embed: url });
    expect(shell.body).toHaveLength(1);
    const [frame] = shell.body;
    expect(frame).not.toBe(shell.inner);
    expect(frame?.tag).toBe('iframe');
    expect(frame?.src).toBe(url);
    expect(frame?.attrs.sandbox).toBe('allow-scripts allow-same-origin allow-forms');
    expect(shell.innerWindow?.postMessage).not.toHaveBeenCalled();
    // 壳页面只许这个 origin 的子 frame
    expect(shell.head.map((meta) => meta.attrs.content)).toEqual([
      'frame-src http://127.0.0.1:6080',
    ]);
    // 再来一次初始化不会叠第二个
    shell.init({ embed: 'https://other.example.com/' });
    expect(shell.body).toEqual([frame]);
  });

  it.each(['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', '/vnc.html', 1])(
    'embed 不是 http(s) 绝对地址（%j）时什么都不渲染',
    (embed) => {
      const shell = bootOuterShell();
      shell.init({ embed, html: '<p>x</p>' });
      expect(shell.body).toEqual([]);
      expect(shell.innerWindow?.postMessage).not.toHaveBeenCalled();
    }
  );

  // dev server 与 PWA 的界面本身是 http(s)：同源的外部页面带 allow-same-origin 就能摸到主界面
  // （window.top.electronAPI、中继登录态），这种地址一律不嵌
  it.each([
    ['http://localhost:5173', 'http://localhost:5173/index.html'],
    ['https://relay.example.com', 'https://RELAY.example.com:443/'],
  ])('embed 和界面同源（%s）时什么都不渲染', (origin, embed) => {
    const shell = bootOuterShell(origin);
    shell.init({ embed });
    expect(shell.body).toEqual([]);
    expect(shell.head.map((meta) => meta.attrs.content)).toEqual(["frame-src 'none'"]);
  });

  it('界面是 file:// 时嵌入本机 http 页面不受影响', () => {
    const shell = bootOuterShell('null');
    shell.init({ embed: 'http://localhost:5173/' });
    expect(shell.body.map((frame) => frame.src)).toEqual(['http://localhost:5173/']);
  });

  it('外层壳在初始化与主题切换时同步 colorScheme，避免暗色模式 iframe 被刷不透明底', () => {
    const shell = bootOuterShell();
    shell.init({ html: '<p>x</p>', theme: 'dark' });
    expect(shell.documentElement.style.colorScheme).toBe('dark');
    shell.pushShellTheme('light');
    expect(shell.documentElement.style.colorScheme).toBe('light');
  });
});

function bootShell(
  file?: { rel: string; text: string },
  session?: {
    sessionId: string | null;
    projectId: string | null;
    kind?: 'normal' | 'secretary';
  },
  initTheme?: {
    theme?: 'light' | 'dark';
    backgroundImage?: boolean;
    tokens?: Record<string, string>;
  }
) {
  const html = readFileSync(new URL('../public/plugin-view.html', import.meta.url), 'utf8');
  const script = html.match(/id="enso-view-bridge">([\s\S]*?)<\/script>/)?.[1];
  if (!script) throw new Error('找不到侧栏桥脚本');
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const classes = new Set<string>();
  const headNodes: Array<{ id: string; textContent: string }> = [];
  const documentElement = {
    dataset: {} as Record<string, string>,
    style: { colorScheme: '' },
    classList: {
      toggle(name: string, force?: boolean) {
        const next = force ?? !classes.has(name);
        if (next) classes.add(name);
        else classes.delete(name);
        return next;
      },
      contains(name: string) {
        return classes.has(name);
      },
    },
  };
  const parent = { postMessage() {} };
  const window = {
    parent,
    addEventListener(type: string, listener: (event: unknown) => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type: string, listener: (event: unknown) => void) {
      listeners.get(type)?.delete(listener);
    },
  };
  const document = {
    documentElement,
    head: {
      prepend(node: { id: string; textContent: string }) {
        headNodes.unshift(node);
      },
    },
    getElementById(id: string) {
      return headNodes.find((node) => node.id === id) ?? null;
    },
    createElement() {
      return { id: '', textContent: '' };
    },
    open() {},
    write() {
      documentElement.dataset = {};
      classes.clear();
      headNodes.length = 0;
    },
    close() {},
  };
  const context = createContext({
    window,
    document,
    Object,
    Promise,
    Map,
    Set,
    Error,
    String,
    Boolean,
  });
  runInContext(script, context);
  let portHandler: ((message: { data: unknown }) => void) | null = null;
  const posted: unknown[] = [];
  const port = {
    postMessage(data: unknown) {
      posted.push(data);
    },
    set onmessage(handler: (message: { data: unknown }) => void) {
      portHandler = handler;
    },
  };
  for (const listener of listeners.get('message') ?? []) {
    listener({
      source: parent,
      data: {
        type: 'enso-view-init',
        theme: initTheme?.theme ?? 'light',
        ...(initTheme?.backgroundImage !== undefined
          ? { backgroundImage: initTheme.backgroundImage }
          : {}),
        ...(initTheme?.tokens ? { tokens: initTheme.tokens } : {}),
        html: '<p>notes</p>',
        storage: {},
        ...(file ? { file } : {}),
        ...(session
          ? {
              session: viewSessionPush(
                session.sessionId,
                session.projectId,
                session.kind ?? 'normal'
              ),
            }
          : {}),
      },
      ports: [port],
    });
  }
  const enso = (window as unknown as { enso: ShellEnso }).enso;
  return {
    enso,
    dataset: documentElement.dataset,
    style: documentElement.style,
    classes,
    hostStyle: () => headNodes.find((node) => node.id === 'enso-host-theme')?.textContent ?? '',
    posted,
    push(
      theme: 'light' | 'dark',
      options?: { backgroundImage?: boolean; tokens?: Record<string, string> }
    ) {
      portHandler?.({ data: viewThemePush(theme, options) });
    },
    pushEvent(name: string, data: unknown) {
      portHandler?.({ data: { type: 'enso-view-event', name, data } });
    },
    pushFile(rel: string, text: string) {
      portHandler?.({ data: { type: 'enso-file', rel, text } });
    },
    pushSession(
      sessionId: string | null,
      projectId: string | null,
      kind: 'normal' | 'secretary' = 'normal'
    ) {
      portHandler?.({ data: viewSessionPush(sessionId, projectId, kind) });
    },
    /** 模拟谁都能往页面窗口 postMessage 的伪造推送 */
    forgeWindowMessage(data: unknown) {
      for (const listener of listeners.get('message') ?? []) listener({ source: window, data });
    },
    pushReply(reply: unknown) {
      portHandler?.({ data: reply });
    },
  };
}

interface ShellEnso {
  theme: string;
  session: null | { sessionId: string | null; projectId: string | null; kind: string };
  onSession(
    listener: (session: { sessionId: string | null; projectId: string | null }) => void
  ): () => void;
  onTheme(listener: (theme: string) => void): () => void;
  on(name: string, listener: (data: unknown) => void): () => void;
  submitAsOwner(input: unknown): Promise<{ sent: boolean }>;
  file: null | {
    rel: string;
    text: string;
    onChange(listener: (file: { rel: string; text: string }) => void): () => void;
    update(text: string): void;
  };
}

describe('enso.submitAsOwner', () => {
  it('只把请求交给宿主，等宿主确认条回话才结束；页面自己拿不到发送结果', async () => {
    const shell = bootShell();
    let settled: unknown = 'pending';
    const result = shell.enso.submitAsOwner({
      formId: 'weekly',
      summary: '发周报',
      payload: { items: [1, 2] },
    });
    void result.then((value) => {
      settled = value;
    });
    expect(shell.posted).toEqual([
      {
        type: 'enso-owner-submit',
        id: 1,
        formId: 'weekly',
        summary: '发周报',
        payload: { items: [1, 2] },
      },
    ]);
    await Promise.resolve();
    expect(settled).toBe('pending');
    shell.pushReply({ id: 1, ok: true, value: { sent: false } });
    await expect(result).resolves.toEqual({ sent: false });
  });
});

describe('当前会话', () => {
  it('初始化带会话；全局页面换会话时收到推送，不变不回调', () => {
    const shell = bootShell(undefined, { sessionId: 's1', projectId: 'p1' });
    expect(shell.enso.session).toEqual({ sessionId: 's1', projectId: 'p1', kind: 'normal' });
    const seen: unknown[] = [];
    const off = shell.enso.onSession((next) => seen.push(next));
    shell.enso.onSession(() => {
      throw new Error('bad listener');
    });
    shell.pushSession('s1', 'p1');
    expect(seen).toEqual([]);
    shell.pushSession('s2', 'p2');
    expect(seen).toEqual([{ sessionId: 's2', projectId: 'p2', kind: 'normal' }]);
    expect(shell.enso.session).toEqual({ sessionId: 's2', projectId: 'p2', kind: 'normal' });
    shell.pushSession(null, null);
    expect(shell.enso.session).toBeNull();
    off();
    shell.pushSession('s3', 'p1');
    expect(seen).toHaveLength(2);
  });

  it('宿主没带会话时为 null', () => {
    expect(bootShell().enso.session).toBeNull();
  });

  it('kind 由宿主填：秘书会话为 secretary，换到普通会话会回调', () => {
    const shell = bootShell(undefined, { sessionId: 'sec', projectId: 'sp', kind: 'secretary' });
    expect(shell.enso.session).toEqual({ sessionId: 'sec', projectId: 'sp', kind: 'secretary' });
    const seen: unknown[] = [];
    shell.enso.onSession((next) => seen.push(next));
    shell.pushSession('sec', 'sp', 'normal');
    expect(seen).toEqual([{ sessionId: 'sec', projectId: 'sp', kind: 'normal' }]);
  });

  it('页面改不了 kind：会话对象冻结，窗口里伪造的会话推送不认', () => {
    const shell = bootShell(undefined, { sessionId: 's1', projectId: 'p1' });
    const session = shell.enso.session as { kind: string };
    expect(() => {
      session.kind = 'secretary';
    }).toThrow(TypeError);
    shell.forgeWindowMessage(viewSessionPush('s1', 'p1', 'secretary'));
    shell.forgeWindowMessage({
      type: 'enso-view-init',
      session: viewSessionPush('s1', 'p1', 'secretary'),
    });
    expect(shell.enso.session).toEqual({ sessionId: 's1', projectId: 'p1', kind: 'normal' });
    expect(Object.getOwnPropertyDescriptor(shell.enso, 'session')?.set).toBeUndefined();
  });

  it('宿主推来的未知 kind 按普通会话处理', () => {
    const shell = bootShell();
    shell.pushReply({ type: 'enso-view-session', sessionId: 's1', projectId: null, kind: 'admin' });
    expect(shell.enso.session).toEqual({ sessionId: 's1', projectId: null, kind: 'normal' });
  });
});

describe('文件查看器', () => {
  it('侧栏页面没有 enso.file', () => {
    expect(bootShell().enso.file).toBeNull();
  });

  it('拿到初始文件，收宿主推送，编辑回传且不回调自己', () => {
    const shell = bootShell({ rel: 'a.csv', text: 'x' });
    const file = shell.enso.file;
    if (!file) throw new Error('缺少 enso.file');
    expect([file.rel, file.text]).toEqual(['a.csv', 'x']);
    const seen: unknown[] = [];
    const off = file.onChange((next) => seen.push(next));
    file.update('y');
    expect(file.text).toBe('y');
    expect(shell.posted).toContainEqual({ type: 'enso-file-edit', text: 'y' });
    expect(seen).toEqual([]);
    shell.pushFile('a.csv', 'z');
    expect(file.text).toBe('z');
    expect(seen).toEqual([{ rel: 'a.csv', text: 'z' }]);
    off();
    shell.pushFile('a.csv', 'w');
    expect(seen).toHaveLength(1);
  });
});

describe('侧栏页面主题', () => {
  it('打开后能订阅主题变化，并同步 data-theme', () => {
    const shell = bootShell();
    expect(shell.enso.theme).toBe('light');
    expect(shell.dataset.theme).toBe('light');
    const seen: string[] = [];
    const unsubscribe = shell.enso.onTheme((theme) => seen.push(theme));
    shell.enso.onTheme(() => {
      throw new Error('bad listener');
    });
    shell.push('dark');
    expect(seen).toEqual(['dark']);
    expect(shell.enso.theme).toBe('dark');
    expect(shell.dataset.theme).toBe('dark');
    shell.push('dark');
    expect(seen).toEqual(['dark']);
    unsubscribe();
    shell.push('light');
    expect(seen).toEqual(['dark']);
    expect(shell.enso.theme).toBe('light');
    expect(shell.dataset.theme).toBe('light');
    shell.push('dark');
    shell.push('light');
    expect(seen).toEqual(['dark']);
  });

  it('同步背景图状态与宿主语义 CSS 变量，且仅在亮暗切换时触发 onTheme', () => {
    const shell = bootShell(undefined, undefined, {
      theme: 'dark',
      backgroundImage: true,
      tokens: {
        '--background': '#1e1e20',
        '--card': '#26262a',
        '--bad': 'red; } body { display: none',
      },
    });
    expect(shell.style.colorScheme).toBe('dark');
    expect(shell.classes.has('bg-image-enabled')).toBe(true);
    expect(shell.dataset.bgImage).toBe('true');
    expect(shell.hostStyle()).toContain('--background:#1e1e20;');
    expect(shell.hostStyle()).toContain('--card:#26262a;');
    expect(shell.hostStyle()).not.toContain('--bad');

    const seen: string[] = [];
    shell.enso.onTheme((theme) => seen.push(theme));
    // 主题仍是 dark，只关背景图并换配色：更新 DOM/样式，不误触发 onTheme
    shell.push('dark', { backgroundImage: false, tokens: { '--background': '#111111' } });
    expect(seen).toEqual([]);
    expect(shell.classes.has('bg-image-enabled')).toBe(false);
    expect(shell.dataset.bgImage).toBeUndefined();
    expect(shell.hostStyle()).toContain('--background:#111111;');
  });

  it('把主进程事件交给同名订阅', () => {
    const shell = bootShell();
    const seen: unknown[] = [];
    const unsubscribe = shell.enso.on('snapshot', (data) => seen.push(data));
    shell.enso.on('snapshot', () => {
      throw new Error('bad listener');
    });
    shell.pushEvent('other', { n: 0 });
    shell.pushEvent('snapshot', { n: 1 });
    expect(seen).toEqual([{ n: 1 }]);
    unsubscribe();
    shell.pushEvent('snapshot', { n: 2 });
    expect(seen).toEqual([{ n: 1 }]);
  });
});
