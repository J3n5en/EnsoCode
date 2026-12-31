const ARRAY_API_PATHS = new Set([
  'electronAPI.extensionPlugins.list',
  'electronAPI.providers.listOauth',
  'electronAPI.workflowPresets.list',
  'electronAPI.secretary.list',
  'electronAPI.worktree.list',
  'electronAPI.assets.skillOccupancy',
  'electronAPI.assets.mcpOccupancy',
  'electronAPI.assets.builtinToolOccupancy',
  'electronAPI.assets.instructionOccupancy',
  'electronAPI.assets.listWorkflowPresets',
  'electronAPI.assets.listSkills',
  'electronAPI.assets.listMcp',
  'electronAPI.usage.list',
]);

function mockResponseFor(joined: string): unknown {
  if (ARRAY_API_PATHS.has(joined)) {
    return [];
  }
  if (joined === 'electronAPI.nodes.list') {
    return { nodes: [], secureStorage: true };
  }
  if (joined === 'electronAPI.nodes.active') {
    return 'local';
  }
  if (joined === 'electronAPI.worktree.statuses') {
    return {};
  }
  if (joined === 'electronAPI.secretary.listTriggers') {
    return {
      ok: true,
      server: {
        running: false,
        port: 0,
        configuredPort: 0,
        host: '127.0.0.1',
      },
      triggers: [],
    };
  }
  if (joined === 'electronAPI.git.status') {
    return {
      ok: true,
      branch: 'enso/0313ff83',
      upstream: 'origin/main',
      ahead: 1,
      behind: 0,
      staged: [{ path: 'docs/tool-cards-redesign.md', status: 'added' }],
      unstaged: [{ path: 'package.json', status: 'modified' }],
      untracked: ['vite.showcase.config.ts'],
      conflicts: [],
    };
  }
  if (joined === 'electronAPI.pair.status') {
    return {
      pairing: false,
      devices: [],
      relayUrl: '',
      relayTrust: 'auto',
    };
  }
  if (joined === 'electronAPI.assets.readSkillDocument') {
    return {
      ok: true,
      filePath: 'SKILL.md',
      body: '# Skill Preview\n\n展示台模拟技能说明正文。',
    };
  }
  return {
    ok: true,
    items: [],
    artifacts: [],
    media: [],
    projects: [],
    models: [],
    entries: [],
    commits: [],
    files: [],
    plugins: [],
    skills: [],
    servers: [],
    devices: [],
    nodes: [],
    staged: [],
    unstaged: [],
    untracked: [],
    conflicts: [],
    triggers: [],
    schedules: [],
    takeovers: [],
    tools: [],
    body: '',
    filePath: '',
  };
}

function createRecursiveStub(path: string[] = []): unknown {
  const fn = (..._args: unknown[]) => {
    const leaf = path[path.length - 1] ?? '';
    if (leaf.startsWith('on') && leaf.length > 2 && /[A-Z]/.test(leaf[2] ?? '')) {
      return () => {};
    }
    return Promise.resolve(mockResponseFor(path.join('.')));
  };
  return new Proxy(fn, {
    get(_target, prop) {
      if (prop === 'then') return undefined;
      if (prop === 'platform') return 'darwin';
      if (prop === 'remote') return false;
      if (prop === 'env') return { platform: 'darwin', arch: 'arm64' };
      if (typeof prop === 'symbol') return undefined;
      return createRecursiveStub([...path, String(prop)]);
    },
  });
}

export function installMockElectronApi(): void {
  if (typeof window === 'undefined') return;
  if (typeof globalThis.ResizeObserver !== 'function') {
    globalThis.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;
  }
  if (typeof window.matchMedia !== 'function') {
    window.matchMedia = (query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList;
  }
  const win = window as unknown as { electronAPI?: unknown };
  if (!win.electronAPI) {
    win.electronAPI = createRecursiveStub(['electronAPI']);
  }
}

installMockElectronApi();
