import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { firstRunDelayMs, ScheduleRunStore } from './scheduleRuns';

const temps: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'schedule-runs-'));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('firstRunDelayMs', () => {
  const HOUR = 3600_000;
  const now = 1_700_000_000_000;

  it('从没跑过：立刻跑', () => {
    expect(firstRunDelayMs(undefined, HOUR, now)).toBe(0);
  });

  it('刚好到期或错过多次：立刻跑一次', () => {
    expect(firstRunDelayMs(now - HOUR, HOUR, now)).toBe(0);
    expect(firstRunDelayMs(now - 30 * HOUR, HOUR, now)).toBe(0);
  });

  it('未到期：只等剩余时间', () => {
    expect(firstRunDelayMs(now - 20 * 60_000, HOUR, now)).toBe(40 * 60_000);
    expect(firstRunDelayMs(now, HOUR, now)).toBe(HOUR);
  });

  it('时钟回拨，上次时间在未来：最多等一个完整间隔', () => {
    expect(firstRunDelayMs(now + 5 * HOUR, HOUR, now)).toBe(HOUR);
  });
});

describe('ScheduleRunStore', () => {
  it('落盘后新实例读得到，按插件和任务分开', () => {
    const root = temp();
    const store = new ScheduleRunStore(root);
    store.markStarted('enso.demo', 'tick', 100);
    store.markStarted('enso.demo', 'sweep', 200);
    store.markStarted('enso.other', 'tick', 300);
    store.markStarted('enso.demo', 'tick', 150);
    const reloaded = new ScheduleRunStore(root);
    expect(reloaded.lastRunAt('enso.demo', 'tick')).toBe(150);
    expect(reloaded.lastRunAt('enso.demo', 'sweep')).toBe(200);
    expect(reloaded.lastRunAt('enso.other', 'tick')).toBe(300);
    expect(reloaded.lastRunAt('enso.other', 'sweep')).toBeUndefined();
    expect(statSync(join(root, 'schedule-runs', 'enso.demo.json')).mode & 0o777).toBe(0o600);
  });

  it('卸载删除后按没跑过处理，不影响别的插件', () => {
    const root = temp();
    const store = new ScheduleRunStore(root);
    store.markStarted('enso.demo', 'tick', 100);
    store.markStarted('enso.other', 'tick', 300);
    store.remove('enso.demo');
    expect(store.lastRunAt('enso.demo', 'tick')).toBeUndefined();
    expect(new ScheduleRunStore(root).lastRunAt('enso.demo', 'tick')).toBeUndefined();
    expect(new ScheduleRunStore(root).lastRunAt('enso.other', 'tick')).toBe(300);
  });

  it('文件损坏或字段不对按没跑过处理，非法 id 不读不写', () => {
    const root = temp();
    mkdirSync(join(root, 'schedule-runs'), { recursive: true });
    writeFileSync(join(root, 'schedule-runs', 'enso.bad.json'), '{not json');
    writeFileSync(
      join(root, 'schedule-runs', 'enso.odd.json'),
      JSON.stringify({ version: 1, lastRunAt: { tick: 'soon', sweep: 42 } })
    );
    const store = new ScheduleRunStore(root);
    expect(store.lastRunAt('enso.bad', 'tick')).toBeUndefined();
    expect(store.lastRunAt('enso.odd', 'tick')).toBeUndefined();
    expect(store.lastRunAt('enso.odd', 'sweep')).toBe(42);
    store.markStarted('../evil', 'tick', 1);
    expect(store.lastRunAt('../evil', 'tick')).toBeUndefined();
  });

  it('写盘失败不抛错，本次运行内仍记得', () => {
    const root = temp();
    writeFileSync(join(root, 'schedule-runs'), 'not a dir');
    const store = new ScheduleRunStore(root);
    expect(() => store.markStarted('enso.demo', 'tick', 100)).not.toThrow();
    expect(store.lastRunAt('enso.demo', 'tick')).toBe(100);
  });
});
