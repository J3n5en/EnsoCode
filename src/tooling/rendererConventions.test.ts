import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(__dirname, '..');
const RENDERER = path.join(SRC, 'renderer');

/** 仅两处既有编辑器/只读视图需要同步高亮，新增 diff 展示必须走 DiffWorkerPool */
const DISABLE_WORKER_POOL_ALLOWLIST = new Set([
  'components/chat/ReadFileView.tsx',
  'components/settings/CodeEditor.tsx',
]);

/** 既有紧凑日期/角色选择器；新增下拉统一使用 @/components/ui/select */
const RAW_SELECT_ALLOWLIST = new Set([
  'components/secretary/SecretaryPanel.tsx',
  'components/secretary/TodoWhenPicker.tsx',
]);

function rendererFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...rendererFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** 扫描完整 JSX 开标签，正确跨过多行属性与嵌套大括号（含箭头函数 `=>`） */
function jsxOpeningTags(source: string, tagName: string): Array<{ index: number; text: string }> {
  const results: Array<{ index: number; text: string }> = [];
  const re = new RegExp(`<${tagName}(?=[\\s/>])`, 'g');
  for (const match of source.matchAll(re)) {
    let pos = match.index + match[0].length;
    let depth = 0;
    let quote: string | null = null;
    while (pos < source.length) {
      const ch = source[pos];
      if (quote) {
        if (ch === '\\') {
          pos += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth = Math.max(0, depth - 1);
      } else if (ch === '>' && depth === 0) {
        results.push({ index: match.index, text: source.slice(match.index, pos + 1) });
        break;
      }
      pos += 1;
    }
  }
  return results;
}

describe('渲染层组件与窗口约束', () => {
  it('禁止在 components/ui/ 外直接导入 @base-ui/react', () => {
    const offenders: string[] = [];
    for (const file of rendererFiles(RENDERER)) {
      const rel = path.relative(RENDERER, file).replaceAll('\\', '/');
      if (rel.startsWith('components/ui/')) continue;
      if (/from\s+['"]@base-ui\/react(?:\/[^'"]+)?['"]/.test(readFileSync(file, 'utf8'))) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('Input 外层 className 禁止直接写 padding（内部输入区须用 [&_input]:p*）', () => {
    const offenders: string[] = [];
    for (const file of rendererFiles(RENDERER)) {
      const source = readFileSync(file, 'utf8');
      for (const tag of jsxOpeningTags(source, 'Input')) {
        for (const cm of tag.text.matchAll(/className\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
          const cls = cm[1] ?? cm[2] ?? '';
          const badTokens = cls
            .split(/\s+/)
            .filter(
              (token) =>
                /^(?:[a-z-]+:)?p[lrxy]?-\S+/.test(token) &&
                !token.startsWith('[&_input]:') &&
                !token.startsWith('group-')
            );
          if (badTokens.length > 0) {
            const line = source.slice(0, tag.index).split('\n').length;
            offenders.push(`${path.relative(RENDERER, file)}:${line} (${badTokens.join(' ')})`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('位于 <Input> 之前的前置绝对定位图标必须带 z-*，防止被 Input 背景遮挡', () => {
    const offenders: string[] = [];
    for (const file of rendererFiles(RENDERER)) {
      const source = readFileSync(file, 'utf8');
      const re =
        /<[A-Z]\w*\s+[^>]*className=["'][^"']*pointer-events-none[^"']*absolute[^"']*["'][^>]*\/>\s*\n\s*<Input\b/g;
      for (const match of source.matchAll(re)) {
        if (!/\bz-\d+\b/.test(match[0])) {
          const line = source.slice(0, match.index).split('\n').length;
          offenders.push(`${path.relative(RENDERER, file)}:${line}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('Zustand store 订阅必须按字段选片，禁止整库订阅 useSettingsStore() / useSessionsStore()', () => {
    const offenders: string[] = [];
    for (const file of rendererFiles(RENDERER)) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(/\buse(?:Settings|Sessions)Store\(\s*\)/g)) {
        const line = source.slice(0, match.index).split('\n').length;
        offenders.push(`${path.relative(RENDERER, file)}:${line} ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('新增 diff 组件不得禁用 worker 高亮池', () => {
    const offenders: string[] = [];
    const offendingFiles = new Set<string>();
    for (const file of rendererFiles(RENDERER)) {
      const rel = path.relative(RENDERER, file).replaceAll('\\', '/');
      if (!readFileSync(file, 'utf8').includes('disableWorkerPool')) continue;
      offendingFiles.add(rel);
      if (!DISABLE_WORKER_POOL_ALLOWLIST.has(rel)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
    const stale = [...DISABLE_WORKER_POOL_ALLOWLIST].filter((rel) => !offendingFiles.has(rel));
    expect(stale, 'allowlisted file no longer disables the worker pool; remove it').toEqual([]);
  });

  it('新增下拉控件不得使用裸 <select>', () => {
    const offenders: string[] = [];
    const offendingFiles = new Set<string>();
    for (const file of rendererFiles(RENDERER)) {
      const rel = path.relative(RENDERER, file).replaceAll('\\', '/');
      if (!/<select\b/.test(readFileSync(file, 'utf8'))) continue;
      offendingFiles.add(rel);
      if (!RAW_SELECT_ALLOWLIST.has(rel)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
    const stale = [...RAW_SELECT_ALLOWLIST].filter((rel) => !offendingFiles.has(rel));
    expect(stale, 'allowlisted file no longer uses a raw <select>; remove it').toEqual([]);
  });

  it('macOS 恢复红绿灯可见性时必须重设 TRAFFIC_LIGHT_POSITION', () => {
    const winIpc = readFileSync(path.join(SRC, 'main/ipc/window.ts'), 'utf8');
    const idx = winIpc.indexOf('setWindowButtonVisibility');
    expect(idx).toBeGreaterThan(-1);
    expect(winIpc.slice(idx, idx + 300)).toContain(
      'setWindowButtonPosition(TRAFFIC_LIGHT_POSITION)'
    );
  });
});
