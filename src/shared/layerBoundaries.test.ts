import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const LAYER_NAMES = ['shared', 'preload', 'renderer', 'agent', 'pluginHost', 'main'] as const;
type LayerName = (typeof LAYER_NAMES)[number];

const LAYER_SET = new Set<string>(LAYER_NAMES);

/**
 * 架构分层 DAG 依赖白名单：只允许从上层指向下层，禁止逆向或跨进程直连。
 * - shared：最底层契约与纯工具，不依赖任何宿主或进程层
 * - preload / renderer / agent / pluginHost：各自独立进程，只能依赖 shared
 * - main：主进程协调层，可引用 shared、agent 与 pluginHost 入口/共享节点工具，禁止依赖 renderer / preload
 */
const ALLOWED_LAYER_IMPORTS: Readonly<Record<LayerName, readonly LayerName[]>> = {
  shared: [],
  preload: ['shared'],
  renderer: ['shared'],
  agent: ['shared'],
  pluginHost: ['shared'],
  main: ['shared', 'agent', 'pluginHost'],
};

interface LayerException {
  /** 相对 src/ 的 POSIX 路径 */
  from: string;
  targetLayer: LayerName;
  specifier: string;
  reason: string;
}

/**
 * 历史最小豁免名单：每条必须精确绑定来源文件、目标层与 specifier。
 * 一旦历史耦合被清理，stale check 会提醒删掉对应豁免，防止名单膨胀。
 */
const ALLOWED_EXCEPTIONS: readonly LayerException[] = [
  {
    from: 'shared/extensionPlugins/authorApi.ts',
    targetLayer: 'main',
    specifier: '../../main/services/extensionPlugins/gate',
    reason: '纯 import type 编译期插件作者 API 类型对齐断言',
  },
  {
    from: 'shared/extensionPlugins/authorApi.ts',
    targetLayer: 'renderer',
    specifier: '../../renderer/plugins/registry',
    reason: '纯 import type 编译期插件槽位类型对齐断言',
  },
  {
    from: 'pluginHost/children.ts',
    targetLayer: 'agent',
    specifier: '../agent/killTree',
    reason: '历史复用进程树终止工具，暂未下沉至 shared',
  },
];

interface CrossLayerEdge {
  from: string;
  fromLayer: LayerName;
  targetLayer: LayerName;
  specifier: string;
}

const SRC_ROOT = path.resolve(import.meta.dirname, '..');

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function walkProductionTsFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkProductionTsFiles(full));
      continue;
    }
    if (
      /\.(ts|tsx|mts|cts)$/.test(entry.name) &&
      !/\.test\.(ts|tsx|mts|cts)$/.test(entry.name) &&
      !entry.name.endsWith('.d.ts')
    ) {
      out.push(full);
    }
  }
  return out;
}

type Token =
  | { kind: 'ident'; value: string }
  | { kind: 'string'; value: string }
  | { kind: 'punct'; value: string };

/** 轻量词法扫描：剥离注释、区分标识符与字符串字面量，支持模板字符串内的 ${...} 表达式 */
function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const len = source.length;
  let i = 0;

  const readQuoted = (quote: string): string => {
    let out = '';
    i += 1; // skip opening quote
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        if (i + 1 < len) out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) {
        i += 1;
        break;
      }
      out += ch;
      i += 1;
    }
    return out;
  };

  const scanTemplate = (): void => {
    i += 1; // skip opening backtick
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        i += 1;
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        let depth = 1;
        const exprStart = i;
        while (i < len && depth > 0) {
          const c = source[i];
          if (c === '\\') {
            i += 2;
            continue;
          }
          if (c === "'" || c === '"') {
            readQuoted(c);
            continue;
          }
          if (c === '`') {
            scanTemplate();
            continue;
          }
          if (c === '/' && source[i + 1] === '/') {
            i += 2;
            while (i < len && source[i] !== '\n') i += 1;
            continue;
          }
          if (c === '/' && source[i + 1] === '*') {
            i += 2;
            while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
            i += 2;
            continue;
          }
          if (c === '{') depth += 1;
          else if (c === '}') {
            depth -= 1;
            if (depth === 0) {
              tokens.push(...tokenize(source.slice(exprStart, i)));
              i += 1;
              break;
            }
          }
          i += 1;
        }
        continue;
      }
      i += 1;
    }
  };

  while (i < len) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      tokens.push({ kind: 'string', value: readQuoted(ch) });
      continue;
    }
    if (ch === '`') {
      scanTemplate();
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) i += 1;
      tokens.push({ kind: 'ident', value: source.slice(start, i) });
      continue;
    }
    tokens.push({ kind: 'punct', value: ch });
    i += 1;
  }

  return tokens;
}

/** 从词法流精准提取静态 import / export from / 动态 import() / 内联 import().Type / require() */
function extractImportSpecifiers(_filePath: string, sourceText: string): string[] {
  const tokens = tokenize(sourceText);
  const specs: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.kind !== 'ident') continue;

    const prev = i > 0 ? tokens[i - 1] : undefined;
    const isMemberAccess = prev?.kind === 'punct' && prev.value === '.';

    if (!isMemberAccess && tok.value === 'import') {
      const next = tokens[i + 1];
      // import 'side-effect'
      if (next?.kind === 'string') {
        specs.push(next.value);
        i += 1;
        continue;
      }
      // import('spec') 或 type T = import('spec').Foo
      if (next?.kind === 'punct' && next.value === '(' && tokens[i + 2]?.kind === 'string') {
        specs.push(tokens[i + 2].value);
        i += 2;
        continue;
      }
      // import [type] ... from 'spec'
      let j = i + 1;
      while (j < tokens.length) {
        const t = tokens[j];
        if (t.kind === 'punct' && t.value === ';') break;
        if (t.kind === 'ident' && t.value === 'from' && tokens[j + 1]?.kind === 'string') {
          specs.push(tokens[j + 1].value);
          i = j + 1;
          break;
        }
        // import x = require('spec') 交由外层 require 分支处理
        if (t.kind === 'ident' && t.value === 'require') break;
        j += 1;
      }
      continue;
    }

    if (!isMemberAccess && tok.value === 'export') {
      // 仅提取 re-export: export [type] { ... } / * [as ns] from 'spec'
      const next = tokens[i + 1];
      if (
        next?.kind === 'ident' &&
        (next.value === 'const' ||
          next.value === 'let' ||
          next.value === 'var' ||
          next.value === 'function' ||
          next.value === 'async' ||
          next.value === 'class' ||
          next.value === 'interface' ||
          next.value === 'enum' ||
          next.value === 'default' ||
          next.value === 'abstract' ||
          next.value === 'declare')
      ) {
        continue;
      }
      let j = i + 1;
      let braceDepth = 0;
      while (j < tokens.length) {
        const t = tokens[j];
        if (t.kind === 'punct') {
          if (t.value === '{') braceDepth += 1;
          else if (t.value === '}') braceDepth = Math.max(0, braceDepth - 1);
          else if (t.value === ';' && braceDepth === 0) break;
          else if (t.value === '=' && braceDepth === 0) break;
        }
        if (
          braceDepth === 0 &&
          t.kind === 'ident' &&
          t.value === 'from' &&
          tokens[j + 1]?.kind === 'string'
        ) {
          specs.push(tokens[j + 1].value);
          i = j + 1;
          break;
        }
        j += 1;
      }
      continue;
    }

    if (!isMemberAccess && tok.value === 'require') {
      if (
        tokens[i + 1]?.kind === 'punct' &&
        tokens[i + 1].value === '(' &&
        tokens[i + 2]?.kind === 'string'
      ) {
        specs.push(tokens[i + 2].value);
        i += 2;
      }
    }
  }

  return specs;
}

function getLayerForAbsPath(absPath: string, srcRoot = SRC_ROOT): LayerName | null {
  const rel = path.relative(srcRoot, absPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const top = rel.split(path.sep)[0];
  return LAYER_SET.has(top) ? (top as LayerName) : null;
}

function resolveTargetLayer(
  fromAbsPath: string,
  specifier: string,
  srcRoot = SRC_ROOT
): LayerName | null {
  const cleanSpec = specifier.split(/[?#]/, 1)[0];
  if (cleanSpec === '@shared' || cleanSpec.startsWith('@shared/')) return 'shared';
  if (cleanSpec.startsWith('@/')) return 'renderer';
  if (cleanSpec === '@platform') return 'main';
  if (cleanSpec.startsWith('.')) {
    const resolved = path.resolve(path.dirname(fromAbsPath), cleanSpec);
    return getLayerForAbsPath(resolved, srcRoot);
  }
  return null;
}

function exceptionKey(e: Pick<LayerException, 'from' | 'targetLayer' | 'specifier'>): string {
  return `${e.from} -> ${e.targetLayer} (${e.specifier})`;
}

function evaluateLayerEdges(
  edges: readonly CrossLayerEdge[],
  exceptions: readonly LayerException[] = ALLOWED_EXCEPTIONS
): { violations: CrossLayerEdge[]; staleExceptions: LayerException[] } {
  const allowedByKey = new Map<string, LayerException>();
  for (const ex of exceptions) allowedByKey.set(exceptionKey(ex), ex);
  const matchedKeys = new Set<string>();
  const violations: CrossLayerEdge[] = [];

  for (const edge of edges) {
    if (edge.fromLayer === edge.targetLayer) continue;
    const allowedTargets = ALLOWED_LAYER_IMPORTS[edge.fromLayer];
    if (allowedTargets.includes(edge.targetLayer)) continue;
    const key = exceptionKey(edge);
    if (allowedByKey.has(key)) {
      matchedKeys.add(key);
      continue;
    }
    violations.push(edge);
  }

  const staleExceptions = exceptions.filter((ex) => !matchedKeys.has(exceptionKey(ex)));
  return { violations, staleExceptions };
}

function collectRepoCrossLayerEdges(srcRoot = SRC_ROOT): CrossLayerEdge[] {
  const edges: CrossLayerEdge[] = [];
  for (const layer of LAYER_NAMES) {
    const layerDir = path.join(srcRoot, layer);
    for (const file of walkProductionTsFiles(layerDir)) {
      const text = fs.readFileSync(file, 'utf8');
      const from = toPosix(path.relative(srcRoot, file));
      for (const specifier of extractImportSpecifiers(file, text)) {
        const targetLayer = resolveTargetLayer(file, specifier, srcRoot);
        if (targetLayer && targetLayer !== layer) {
          edges.push({ from, fromLayer: layer, targetLayer, specifier });
        }
      }
    }
  }
  return edges;
}

function hasCycle(graph: Readonly<Record<LayerName, readonly LayerName[]>>): boolean {
  const visiting = new Set<LayerName>();
  const visited = new Set<LayerName>();

  const dfs = (node: LayerName): boolean => {
    if (visiting.has(node)) return true;
    if (visited.has(node)) return false;
    visiting.add(node);
    for (const next of graph[node]) {
      if (dfs(next)) return true;
    }
    visiting.delete(node);
    visited.add(node);
    return false;
  };

  return LAYER_NAMES.some((layer) => dfs(layer));
}

describe('TypeScript 架构分层依赖边界', () => {
  it('分层依赖白名单本身构成无环 DAG', () => {
    expect(hasCycle(ALLOWED_LAYER_IMPORTS)).toBe(false);
  });

  // 同步扫全仓源码：单跑约 0.6s，全量并发时实测 9.4s，默认 5s 会误报超时
  it('全仓生产源码严格遵守分层 DAG，无未豁免越界导入且无陈旧豁免', { timeout: 60_000 }, () => {
    const edges = collectRepoCrossLayerEdges();
    expect(edges.length).toBeGreaterThan(0);

    const { violations, staleExceptions } = evaluateLayerEdges(edges);

    expect(
      violations.map(
        (v) => `${v.from} (${v.fromLayer}) -/-> ${v.targetLayer} via "${v.specifier}"`
      ),
      '检测到新增跨层越界依赖：请通过 src/shared 契约或 IPC/消息协议解耦'
    ).toEqual([]);

    expect(
      staleExceptions.map((ex) => `${ex.from} -> ${ex.targetLayer} (${ex.specifier})`),
      '存在已失效的历史豁免条目，请从 ALLOWED_EXCEPTIONS 中移除'
    ).toEqual([]);
  });

  it('词法提取器准确识别静态/动态/重导出/类型导入，并忽略注释与字符串', () => {
    const sample = `
      // import { fake } from '../main/secret';
      /* export * from '../agent/fake'; */
      const literal = "import x from '../preload/fake'";
      import { a } from '@shared/types/agent';
      import type { B } from '../main/platform/api';
      export { c } from '../renderer/App';
      const dyn = () => import('../pluginHost/index?modulePath');
      const req = require('../agent/killTree');
      type Inline = import('../preload/index').PreloadApi;
    `;
    const specs = extractImportSpecifiers('src/shared/sample.ts', sample);
    expect(specs).toEqual([
      '@shared/types/agent',
      '../main/platform/api',
      '../renderer/App',
      '../pluginHost/index?modulePath',
      '../agent/killTree',
      '../preload/index',
    ]);
  });

  it('规则引擎拦截各类新增越界并检出陈旧豁免', () => {
    const syntheticEdges: CrossLayerEdge[] = [
      {
        from: 'shared/foo.ts',
        fromLayer: 'shared',
        targetLayer: 'agent',
        specifier: '../agent/supervisor',
      },
      {
        from: 'renderer/App.tsx',
        fromLayer: 'renderer',
        targetLayer: 'main',
        specifier: '@platform',
      },
      {
        from: 'preload/index.ts',
        fromLayer: 'preload',
        targetLayer: 'renderer',
        specifier: '@/stores/sessions',
      },
      {
        from: 'agent/supervisor.ts',
        fromLayer: 'agent',
        targetLayer: 'main',
        specifier: '../main/ipc/agent',
      },
      {
        from: 'main/index.ts',
        fromLayer: 'main',
        targetLayer: 'renderer',
        specifier: '../renderer/App',
      },
      // 合法边不应报错
      {
        from: 'renderer/App.tsx',
        fromLayer: 'renderer',
        targetLayer: 'shared',
        specifier: '@shared/types/agent',
      },
    ];

    const fakeExceptions: LayerException[] = [
      {
        from: 'shared/alreadyFixed.ts',
        targetLayer: 'main',
        specifier: '../main/old',
        reason: 'should be flagged as stale',
      },
    ];

    const { violations, staleExceptions } = evaluateLayerEdges(syntheticEdges, fakeExceptions);
    expect(violations).toHaveLength(5);
    expect(violations.map((v) => `${v.fromLayer}->${v.targetLayer}`)).toEqual([
      'shared->agent',
      'renderer->main',
      'preload->renderer',
      'agent->main',
      'main->renderer',
    ]);
    expect(staleExceptions).toHaveLength(1);
    expect(staleExceptions[0]?.from).toBe('shared/alreadyFixed.ts');
  });

  it('路径解析正确处理别名前缀、query 后缀与相对路径', () => {
    const root = '/repo/src';
    expect(resolveTargetLayer('/repo/src/renderer/App.tsx', '@shared/types/agent', root)).toBe(
      'shared'
    );
    expect(resolveTargetLayer('/repo/src/preload/index.ts', '@/components/Chat', root)).toBe(
      'renderer'
    );
    expect(resolveTargetLayer('/repo/src/renderer/App.tsx', '@platform', root)).toBe('main');
    expect(
      resolveTargetLayer('/repo/src/main/desktop/platform.ts', '../../agent/index?modulePath', root)
    ).toBe('agent');
    expect(resolveTargetLayer('/repo/src/shared/a.ts', 'node:path', root)).toBeNull();
    expect(resolveTargetLayer('/repo/src/shared/a.ts', 'vitest', root)).toBeNull();
  });
});
