import { describe, expect, it } from 'vitest';
import type { MentionSegment } from '@/components/chat/mentionComposer';
import {
  type ComposerDraft,
  composerDraftLostOnRestart,
  createComposerDrafts,
  type DraftStorage,
} from './composerDrafts';

function memoryStorage(): DraftStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get length() {
      return data.size;
    },
    key: (index) => [...data.keys()][index] ?? null,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, String(value)),
    removeItem: (key) => void data.delete(key),
  };
}

const text = (value: string): ComposerDraft => ({
  segments: [{ type: 'text', text: value }],
  images: [],
  slashes: [],
});

/** 模拟页面重载：同一份 storage，全新的内存 */
function reload(storage: DraftStorage, options: { limit?: number; maxChars?: number } = {}) {
  return createComposerDrafts({ storage: () => storage, ...options });
}

describe('composerDrafts 输入框草稿持久化', () => {
  it('重载后按会话恢复文本、@ 卡片、引用、斜杠命令和收件人', () => {
    const storage = memoryStorage();
    const segments: MentionSegment[] = [
      { type: 'text', text: '看一下 ' },
      { type: 'file', path: 'src/a.ts' },
      { type: 'chat', label: '旧会话', sessionFile: '/s/a.jsonl', conversationId: 'c1' },
      { type: 'quote', text: '引用的一段', originalLines: 3 },
    ];
    const recipient = {
      kind: 'agent-type',
      id: 'builtin:explore',
      typeKey: 'builtin:explore',
      label: 'Explore',
      displayName: 'Explore',
      description: '只读探索',
      source: 'builtin',
      locked: false,
      canDisable: true,
      canEdit: false,
    } as const;
    reload(storage).set('a', { segments, images: [], slashes: ['/plan'], recipient });
    reload(storage).set('b', text('另一个会话'));

    const after = reload(storage);
    expect(after.get('a')).toEqual({ segments, images: [], slashes: ['/plan'], recipient });
    expect(after.get('b')?.segments).toEqual([{ type: 'text', text: '另一个会话' }]);
    expect(after.get('c')).toBeUndefined();
  });

  it('图片只留在内存，不落盘；元素卡片恢复后不再绑定截图', () => {
    const storage = memoryStorage();
    const drafts = reload(storage);
    const image = { data: 'base64-body', mimeType: 'image/png', id: 'img-1' };
    drafts.set('a', {
      segments: [
        {
          type: 'ui-element',
          id: 'el',
          label: 'Button',
          path: 'App.tsx',
          text: '<b>',
          imageId: 'img-1',
        },
      ],
      images: [image],
      slashes: [],
    });
    drafts.set('only-image', { segments: [], images: [image], slashes: [] });

    expect(drafts.get('a')?.images).toEqual([image]);
    expect([...storage.data.values()].join('')).not.toContain('base64-body');
    expect(storage.data.has('enso-composer-draft:only-image')).toBe(false);

    const after = reload(storage);
    expect(after.get('a')).toEqual({
      segments: [
        {
          type: 'ui-element',
          id: 'el',
          label: 'Button',
          path: 'App.tsx',
          text: '<b>',
          imageId: '',
        },
      ],
      images: [],
      slashes: [],
    });
    expect(after.get('only-image')).toBeUndefined();
  });

  it('发送后删除：内存与磁盘都清掉，重载也不会回来', () => {
    const storage = memoryStorage();
    const drafts = reload(storage);
    drafts.set('a', text('要发出去的话'));
    drafts.delete('a');
    expect(drafts.get('a')).toBeUndefined();
    expect(reload(storage).get('a')).toBeUndefined();
    expect(storage.data.size).toBe(0);
  });

  it('清空输入即删除条目，空白不算草稿', () => {
    const storage = memoryStorage();
    const drafts = reload(storage);
    drafts.set('a', text('x'));
    drafts.set('a', text('   '));
    expect(storage.data.size).toBe(0);
    expect(drafts.get('a')).toBeUndefined();
  });

  it('超过会话数上限时淘汰最久未编辑的草稿，改动已有草稿不触发淘汰', () => {
    const storage = memoryStorage();
    let clock = 0;
    const drafts = createComposerDrafts({ storage: () => storage, now: () => ++clock, limit: 3 });
    drafts.set('a', text('a'));
    drafts.set('b', text('b'));
    drafts.set('c', text('c'));
    drafts.set('a', text('a 改过'));
    drafts.set('d', text('d'));

    expect([...storage.data.keys()].sort()).toEqual([
      'enso-composer-draft:a',
      'enso-composer-draft:c',
      'enso-composer-draft:d',
    ]);
    expect(drafts.get('b')).toBeUndefined();
    expect(reload(storage).get('a')?.segments).toEqual([{ type: 'text', text: 'a 改过' }]);
  });

  it('损坏条目最先被淘汰，不影响读其它草稿', () => {
    const storage = memoryStorage();
    storage.setItem('enso-composer-draft:broken', '{not json');
    storage.setItem('other-feature', 'keep');
    const drafts = createComposerDrafts({ storage: () => storage, limit: 2 });
    expect(drafts.get('broken')).toBeUndefined();
    drafts.set('a', text('a'));
    drafts.set('b', text('b'));
    expect(storage.data.has('enso-composer-draft:broken')).toBe(false);
    expect(storage.getItem('other-feature')).toBe('keep');
  });

  it('单条过长不落盘但内存保留，旧的落盘版本被移除', () => {
    const storage = memoryStorage();
    const drafts = reload(storage, { maxChars: 200 });
    drafts.set('a', text('短'));
    drafts.set('a', text('长'.repeat(500)));
    expect(drafts.get('a')?.segments[0]).toEqual({ type: 'text', text: '长'.repeat(500) });
    expect(reload(storage).get('a')).toBeUndefined();
  });

  it('不可信字段被丢弃：未知段、非 Agent 收件人', () => {
    const storage = memoryStorage();
    storage.setItem(
      'enso-composer-draft:a',
      JSON.stringify({
        v: 1,
        at: 1,
        segments: [{ type: 'text', text: 'ok', extra: 1 }, { type: 'script', src: 'x' }, null],
        slashes: ['/plan', 3, ''],
        recipient: { kind: 'file', id: 'f', label: 'f', relativePath: 'f' },
      })
    );
    expect(reload(storage).get('a')).toEqual({
      segments: [{ type: 'text', text: 'ok' }],
      images: [],
      slashes: ['/plan'],
    });
  });

  it('persist=false 只留内存', () => {
    const storage = memoryStorage();
    const drafts = reload(storage);
    drafts.set('btw', text('旁路'), false);
    expect(drafts.get('btw')?.segments).toEqual([{ type: 'text', text: '旁路' }]);
    expect(storage.data.size).toBe(0);
  });

  it('图片、persist=false 和超长草稿留在内存，可从存储恢复的仍可被淘汰后再读回', () => {
    const storage = memoryStorage();
    const drafts = reload(storage, { limit: 3, maxChars: 80 });
    const imgDraft = (data: string) => ({
      segments: [],
      images: [{ data, mimeType: 'image/png' }],
      slashes: [],
    });
    drafts.set('img-1', imgDraft('AAA'));
    drafts.set('btw-2', text('b'), false);
    drafts.set('cap', {
      segments: [{ type: 'text', text: '图' }],
      images: [{ data: 'BBB', mimeType: 'image/png' }],
      slashes: [],
    });
    drafts.set('long', text('长'.repeat(30)));
    drafts.set('saved', text('短'));
    drafts.set('saved-2', text('也短'));

    expect(drafts.get('img-1')?.images[0]?.data).toBe('AAA');
    expect(drafts.get('btw-2')?.segments).toEqual([{ type: 'text', text: 'b' }]);
    expect(drafts.get('cap')?.images[0]?.data).toBe('BBB');
    expect(drafts.get('long')?.segments[0]).toEqual({ type: 'text', text: '长'.repeat(30) });
    storage.removeItem('enso-composer-draft:saved');
    expect(drafts.get('saved')).toBeUndefined();
    expect(reload(storage).get('saved-2')?.segments).toEqual([{ type: 'text', text: '也短' }]);
    expect(storage.data.has('enso-composer-draft:img-1')).toBe(false);
    expect(storage.data.has('enso-composer-draft:btw-2')).toBe(false);
    expect(storage.data.has('enso-composer-draft:long')).toBe(false);
  });

  it('另一个窗口已发出并清掉的草稿，本窗口原样回写不会把它写回来；真改了才写', () => {
    const storage = memoryStorage();
    const tabA = reload(storage);
    const tabB = reload(storage);
    tabA.set('a', text('要发出去的话'));
    // B 打开同一会话，读到同一份草稿并原样还原
    const shown = tabB.get('a');
    expect(shown?.segments).toEqual([{ type: 'text', text: '要发出去的话' }]);
    tabA.delete('a');
    // B 点一下光标、切走保存、还原后回写元数据：内容没变
    tabB.set('a', { segments: [{ type: 'text', text: '要发出去的话' }], images: [], slashes: [] });
    tabB.set('a', { ...text('要发出去的话') });
    expect(reload(storage).get('a')).toBeUndefined();

    tabB.set('a', text('要发出去的话，再补一句'));
    expect(reload(storage).get('a')?.segments).toEqual([
      { type: 'text', text: '要发出去的话，再补一句' },
    ]);
  });

  it('内容不变的回写不刷新编辑时间，淘汰仍按最后一次真实编辑', () => {
    const storage = memoryStorage();
    let clock = 0;
    const drafts = createComposerDrafts({ storage: () => storage, now: () => ++clock, limit: 2 });
    drafts.set('a', text('a'));
    drafts.set('b', text('b'));
    // 光标移动、keyup 等只是再报一遍同样内容
    drafts.set('a', text('a'));
    drafts.set('c', text('c'));
    expect([...storage.data.keys()].sort()).toEqual([
      'enso-composer-draft:b',
      'enso-composer-draft:c',
    ]);
  });

  it('存储不可用或写满时不抛错，内存草稿照常', () => {
    const full: DraftStorage = {
      ...memoryStorage(),
      length: 0,
      key: () => null,
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    const drafts = createComposerDrafts({ storage: () => full });
    expect(() => drafts.set('a', text('a'))).not.toThrow();
    expect(drafts.get('a')?.segments).toEqual([{ type: 'text', text: 'a' }]);
    const missing = createComposerDrafts({ storage: () => undefined });
    expect(() => missing.set('a', text('a'))).not.toThrow();
    expect(missing.get('a')).toBeDefined();
  });
});

describe('composerDraftLostOnRestart 重启后会丢的草稿', () => {
  const image = { data: 'aGk=', mimeType: 'image/png' };

  it('落盘会话的文本、斜杠命令重载后原样还原，不算会丢', () => {
    const storage = memoryStorage();
    const draft = { ...text('写到一半'), slashes: ['/plan'] };
    reload(storage).set('c1', draft);
    expect(reload(storage).get('c1')).toEqual(draft);
    expect(composerDraftLostOnRestart(draft, true)).toBe(false);
  });

  it('图片不落盘、不落盘会话的草稿只在内存，重载后没了，算会丢', () => {
    const storage = memoryStorage();
    const withImage = { ...text('看图'), images: [image] };
    reload(storage).set('c1', withImage);
    expect(reload(storage).get('c1')?.images).toEqual([]);
    expect(composerDraftLostOnRestart(withImage, true)).toBe(true);

    reload(storage).set('side', text('旁路'), false);
    expect(reload(storage).get('side')).toBeUndefined();
    expect(composerDraftLostOnRestart(text('旁路'), false)).toBe(true);
  });

  it('空草稿不算会丢', () => {
    expect(composerDraftLostOnRestart(text('  '), false)).toBe(false);
  });
});
