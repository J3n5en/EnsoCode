import type { ExtensionPluginSummary } from '@shared/extensionPlugins/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PLUGIN_SORT,
  naturalDirection,
  PLUGIN_SORT_STORAGE_KEY,
  type PluginSortChoice,
  readPluginSortChoice,
  type StorageLike,
  sortPlugins,
  toggleSortDirection,
  withSortKey,
  writePluginSortChoice,
} from './pluginSorting';

const summary = (
  id: string,
  name: string,
  installedAt: number,
  state: ExtensionPluginSummary['state']
) => ({ id, name, installedAt, state }) as ExtensionPluginSummary;

const alpha = summary('p.alpha', 'Alpha', 1, 'enabled');
const beta = summary('p.beta', 'Beta', 3, 'disabled');
const charlie = summary('p.charlie', 'Charlie', 2, 'crashed');
const all = [beta, charlie, alpha];

const names = (plugins: ExtensionPluginSummary[]) => plugins.map((plugin) => plugin.name);
const order = (choice: PluginSortChoice, plugins = all) => names(sortPlugins(plugins, choice));

const memoryStorage = (initial: Record<string, string> = {}) => {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
};

describe('sortPlugins', () => {
  it('按名称排序', () => {
    expect(order({ key: 'name', direction: 'asc' })).toEqual(['Alpha', 'Beta', 'Charlie']);
    expect(order({ key: 'name', direction: 'desc' })).toEqual(['Charlie', 'Beta', 'Alpha']);
  });

  it('名称按自然数字顺序、不分大小写', () => {
    const plugins = [
      summary('a', 'Plugin 10', 1, 'enabled'),
      summary('b', 'plugin 2', 1, 'enabled'),
      summary('c', 'Plugin 1', 1, 'enabled'),
    ];
    expect(order({ key: 'name', direction: 'asc' }, plugins)).toEqual([
      'Plugin 1',
      'plugin 2',
      'Plugin 10',
    ]);
  });

  it('按安装时间排序，默认最新在前', () => {
    expect(order(withSortKey({ key: 'name', direction: 'asc' }, 'installed'))).toEqual([
      'Beta',
      'Charlie',
      'Alpha',
    ]);
    expect(order({ key: 'installed', direction: 'asc' })).toEqual(['Alpha', 'Charlie', 'Beta']);
  });

  it('按启用状态排序：启用、崩溃、停用', () => {
    expect(order({ key: 'state', direction: 'asc' })).toEqual(['Alpha', 'Charlie', 'Beta']);
    expect(order({ key: 'state', direction: 'desc' })).toEqual(['Beta', 'Charlie', 'Alpha']);
  });

  it('主键相同时按名称再按 id 兜底，与方向无关', () => {
    const plugins = [
      summary('z.2', 'zed', 5, 'enabled'),
      summary('ann', 'Ann', 5, 'enabled'),
      summary('z.1', 'Zed', 5, 'enabled'),
    ];
    const ids = (choice: PluginSortChoice) =>
      sortPlugins(plugins, choice).map((plugin) => plugin.id);
    expect(ids({ key: 'installed', direction: 'asc' })).toEqual(['ann', 'z.1', 'z.2']);
    expect(ids({ key: 'installed', direction: 'desc' })).toEqual(['ann', 'z.1', 'z.2']);
    expect(ids({ key: 'state', direction: 'desc' })).toEqual(['ann', 'z.1', 'z.2']);
  });

  it('返回新数组，不改入参', () => {
    const input = [...all];
    const sorted = sortPlugins(input, DEFAULT_PLUGIN_SORT);
    expect(names(input)).toEqual(['Beta', 'Charlie', 'Alpha']);
    expect(sorted).not.toBe(input);
  });

  it('空列表返回空列表', () => {
    expect(sortPlugins([], DEFAULT_PLUGIN_SORT)).toEqual([]);
  });
});

describe('排序选择', () => {
  it('默认沿用升级前的顺序：Main 按注册表即安装先后返回，最早安装在前', () => {
    const registryOrder = [
      summary('p.zulu', 'Zulu', 10, 'disabled'),
      summary('p.mike', 'mike', 20, 'enabled'),
      summary('p.alpha', 'Alpha', 30, 'crashed'),
    ];
    expect(names(sortPlugins(registryOrder, DEFAULT_PLUGIN_SORT))).toEqual(names(registryOrder));
  });

  it('各依据的自然方向', () => {
    expect(naturalDirection('name')).toBe('asc');
    expect(naturalDirection('state')).toBe('asc');
    expect(naturalDirection('installed')).toBe('desc');
  });

  it('换依据取它的自然方向，再点当前依据保留方向', () => {
    expect(withSortKey({ key: 'name', direction: 'asc' }, 'installed')).toEqual({
      key: 'installed',
      direction: 'desc',
    });
    expect(withSortKey({ key: 'installed', direction: 'desc' }, 'state')).toEqual({
      key: 'state',
      direction: 'asc',
    });
    expect(withSortKey({ key: 'installed', direction: 'asc' }, 'installed')).toEqual({
      key: 'installed',
      direction: 'asc',
    });
  });

  it('切换方向保留依据', () => {
    expect(toggleSortDirection({ key: 'state', direction: 'asc' })).toEqual({
      key: 'state',
      direction: 'desc',
    });
    expect(toggleSortDirection({ key: 'state', direction: 'desc' })).toEqual({
      key: 'state',
      direction: 'asc',
    });
  });
});

describe('排序偏好存取', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('写入后读回同一选择', () => {
    const storage = memoryStorage();
    writePluginSortChoice({ key: 'installed', direction: 'asc' }, storage);
    expect(storage.data.has(PLUGIN_SORT_STORAGE_KEY)).toBe(true);
    expect(readPluginSortChoice(storage)).toEqual({ key: 'installed', direction: 'asc' });
  });

  it('没存过、没有存储时用默认', () => {
    expect(readPluginSortChoice(memoryStorage())).toEqual(DEFAULT_PLUGIN_SORT);
    expect(readPluginSortChoice(null)).toEqual(DEFAULT_PLUGIN_SORT);
  });

  it.each([
    ['坏 JSON', '{key:'],
    ['未知依据', JSON.stringify({ key: 'size', direction: 'asc' })],
    ['未知方向', JSON.stringify({ key: 'name', direction: 'up' })],
    ['原型上的属性名', JSON.stringify({ key: 'toString', direction: 'asc' })],
    ['不是对象', JSON.stringify('installed')],
    ['null', 'null'],
    ['数组', JSON.stringify(['installed', 'asc'])],
  ])('存的值是%s时退回默认', (_label, raw) => {
    const storage = memoryStorage({ [PLUGIN_SORT_STORAGE_KEY]: raw });
    expect(readPluginSortChoice(storage)).toEqual(DEFAULT_PLUGIN_SORT);
  });

  it('存储读写抛错时不冒泡', () => {
    const broken: StorageLike = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect(readPluginSortChoice(broken)).toEqual(DEFAULT_PLUGIN_SORT);
    expect(() => writePluginSortChoice({ key: 'state', direction: 'asc' }, broken)).not.toThrow();
  });

  it('不传存储时用全局 localStorage', () => {
    const storage = memoryStorage();
    vi.stubGlobal('localStorage', storage);
    writePluginSortChoice({ key: 'state', direction: 'desc' });
    expect(readPluginSortChoice()).toEqual({ key: 'state', direction: 'desc' });
    expect(storage.data.has(PLUGIN_SORT_STORAGE_KEY)).toBe(true);
  });

  it('访问全局 localStorage 抛错时用默认、写入不抛', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get: () => {
        throw new Error('SecurityError');
      },
    });
    try {
      expect(readPluginSortChoice()).toEqual(DEFAULT_PLUGIN_SORT);
      expect(() => writePluginSortChoice({ key: 'state', direction: 'asc' })).not.toThrow();
    } finally {
      if (original) Object.defineProperty(globalThis, 'localStorage', original);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });
});
