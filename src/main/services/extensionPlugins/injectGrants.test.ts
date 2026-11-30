import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginInjectGrantStore } from './injectGrants';

const dirs: string[] = [];
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'enso-inject-grants-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('PluginInjectGrantStore', () => {
  it('按插件持久化登记根会话，重启后仍生效；子会话 id 归并到根会话', () => {
    const root = makeRoot();
    const store = new PluginInjectGrantStore(root);
    expect(store.has('enso.scheduler', 's1')).toBe(false);
    store.grant('enso.scheduler', 's1::sub-1');
    expect(store.has('enso.scheduler', 's1')).toBe(true);
    expect(store.has('enso.scheduler', 's2')).toBe(false);
    expect(store.has('other.plugin', 's1')).toBe(false);

    // 重新加载验证落盘
    const reloaded = new PluginInjectGrantStore(root);
    expect(reloaded.has('enso.scheduler', 's1')).toBe(true);
    expect(reloaded.has('enso.scheduler', 's2')).toBe(false);
  });

  it('删会话从所有插件移除该会话；卸载插件删除整个白名单文件', () => {
    const root = makeRoot();
    const store = new PluginInjectGrantStore(root);
    store.grant('enso.scheduler', 's1');
    store.grant('enso.scheduler', 's2');
    store.grant('other.plugin', 's1');

    store.forgetSession('s1');
    expect(store.has('enso.scheduler', 's1')).toBe(false);
    expect(store.has('enso.scheduler', 's2')).toBe(true);
    expect(store.has('other.plugin', 's1')).toBe(false);

    store.remove('enso.scheduler');
    expect(store.has('enso.scheduler', 's2')).toBe(false);
    expect(new PluginInjectGrantStore(root).has('enso.scheduler', 's2')).toBe(false);
  });

  it('非法 pluginId 被忽略不写盘', () => {
    const root = makeRoot();
    const store = new PluginInjectGrantStore(root);
    store.grant('../bad', 's1');
    expect(store.has('../bad', 's1')).toBe(false);
  });
});
