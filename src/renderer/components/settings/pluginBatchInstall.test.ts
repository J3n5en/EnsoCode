import { describe, expect, it } from 'vitest';
import {
  type BatchInstallOutcome,
  createBatchInstaller,
  missingPermissions,
  removeFromSelection,
  runBatchInstall,
  summarizeBatchResults,
  togglePluginSelection,
} from './pluginBatchInstall';

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('选中集合', () => {
  it('翻转两次回到原状，且不改动传入的集合', () => {
    const original = new Set(['a']);
    const once = togglePluginSelection(original, 'b');
    expect([...once]).toEqual(['a', 'b']);
    expect([...togglePluginSelection(once, 'b')]).toEqual(['a']);
    expect([...togglePluginSelection(once, 'a')]).toEqual(['b']);
    expect([...original]).toEqual(['a']);
  });

  it('批量移除成功项，没选中的 id 忽略，原集合不变', () => {
    const original = new Set(['a', 'b', 'c']);
    expect([...removeFromSelection(original, ['a', 'c', 'zzz'])]).toEqual(['b']);
    expect([...original]).toEqual(['a', 'b', 'c']);
  });
});

describe('runBatchInstall', () => {
  it('严格串行：上一项结束才开始下一项，进度 index 递增', async () => {
    const log: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const starts: { index: number; total: number; id: string }[] = [];
    const results = await runBatchInstall(
      ['a', 'b', 'c'],
      async (id) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        log.push(`start:${id}`);
        await tick();
        log.push(`end:${id}`);
        inFlight -= 1;
        return { ok: true };
      },
      { onStart: (p) => starts.push(p) }
    );
    expect(log).toEqual(['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
    expect(maxInFlight).toBe(1);
    expect(starts).toEqual([
      { index: 0, total: 3, id: 'a' },
      { index: 1, total: 3, id: 'b' },
      { index: 2, total: 3, id: 'c' },
    ]);
    expect(results).toEqual([
      { id: 'a', ok: true },
      { id: 'b', ok: true },
      { id: 'c', ok: true },
    ]);
  });

  it('某一项 reject 后其余继续，结果顺序与输入一致', async () => {
    const called: string[] = [];
    const reported: string[] = [];
    const results = await runBatchInstall(
      ['a', 'b', 'c'],
      async (id) => {
        called.push(id);
        if (id === 'b') throw new Error('network down');
        return { ok: true };
      },
      { onResult: (r) => reported.push(`${r.id}:${r.ok}`) }
    );
    expect(called).toEqual(['a', 'b', 'c']);
    expect(reported).toEqual(['a:true', 'b:false', 'c:true']);
    expect(results).toEqual([
      { id: 'a', ok: true },
      { id: 'b', ok: false, error: 'network down' },
      { id: 'c', ok: true },
    ]);
  });

  it('某一项同步抛错（不是 Error 实例也行）记为失败并继续', async () => {
    const results = await runBatchInstall(['a', 'b'], (id) => {
      if (id === 'a') throw 'boom';
      return Promise.resolve({ ok: true });
    });
    expect(results).toEqual([
      { id: 'a', ok: false, error: 'boom' },
      { id: 'b', ok: true },
    ]);
  });

  it('installOne 返回的失败与待授权原样进结果', async () => {
    const outcomes: Record<string, BatchInstallOutcome> = {
      a: { ok: false, error: 'stage failed' },
      b: { ok: true, needsApproval: true },
    };
    const results = await runBatchInstall(['a', 'b'], async (id) => outcomes[id]);
    expect(results).toEqual([
      { id: 'a', ok: false, error: 'stage failed' },
      { id: 'b', ok: true, needsApproval: true },
    ]);
  });

  it('重复 id 只装一次，按首次出现的顺序', async () => {
    const called: string[] = [];
    const totals: number[] = [];
    const results = await runBatchInstall(
      ['b', 'a', 'b', 'a', 'c'],
      async (id) => {
        called.push(id);
        return { ok: true };
      },
      { onStart: (p) => totals.push(p.total) }
    );
    expect(called).toEqual(['b', 'a', 'c']);
    expect(totals).toEqual([3, 3, 3]);
    expect(results.map((r) => r.id)).toEqual(['b', 'a', 'c']);
  });

  it('空列表直接返回空结果', async () => {
    let calls = 0;
    const results = await runBatchInstall([], async () => {
      calls += 1;
      return { ok: true };
    });
    expect(results).toEqual([]);
    expect(calls).toBe(0);
  });
});

describe('summarizeBatchResults', () => {
  it('成功、待授权、失败互斥计数，并按顺序列出失败原因', () => {
    expect(
      summarizeBatchResults([
        { id: 'a', ok: true },
        { id: 'b', ok: false, error: 'download failed' },
        { id: 'c', ok: true, needsApproval: true },
        { id: 'd', ok: false },
        { id: 'e', ok: true, needsApproval: false },
      ])
    ).toEqual({
      total: 5,
      succeeded: 2,
      needsApproval: 1,
      failed: 2,
      failures: [{ id: 'b', error: 'download failed' }, { id: 'd' }],
    });
  });

  it('空结果全为 0', () => {
    expect(summarizeBatchResults([])).toEqual({
      total: 0,
      succeeded: 0,
      needsApproval: 0,
      failed: 0,
      failures: [],
    });
  });
});

describe('createBatchInstaller', () => {
  it('上一批没结束时再调用返回 null，且不触发安装；结束后可以再跑', async () => {
    const calls: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const install = createBatchInstaller(async (id) => {
      calls.push(id);
      await gate;
      return { ok: true };
    });

    const first = install(['a', 'b']);
    const second = install(['a', 'b', 'c']);
    expect(await second).toBeNull();
    release();
    expect(await first).toEqual([
      { id: 'a', ok: true },
      { id: 'b', ok: true },
    ]);
    expect(calls).toEqual(['a', 'b']);

    expect(await install(['c'])).toEqual([{ id: 'c', ok: true }]);
    expect(calls).toEqual(['a', 'b', 'c']);
  });

  it('钩子抛错后锁也会释放', async () => {
    const install = createBatchInstaller(async () => ({ ok: true }));
    await expect(
      install(['a'], {
        onStart: () => {
          throw new Error('hook failed');
        },
      })
    ).rejects.toThrow('hook failed');
    expect(await install(['a'])).toEqual([{ id: 'a', ok: true }]);
  });
});

describe('missingPermissions', () => {
  it('下载包的权限都在确认列表里时为空', () => {
    expect(missingPermissions(['ui.view', 'agent.tool'], ['agent.tool'])).toEqual([]);
    expect(missingPermissions([], [])).toEqual([]);
  });

  it('列出确认时没出现的权限，保持下载包里的顺序', () => {
    expect(missingPermissions(['ui.view'], ['net.fetch', 'ui.view', 'fs.write'])).toEqual([
      'net.fetch',
      'fs.write',
    ]);
  });
});
