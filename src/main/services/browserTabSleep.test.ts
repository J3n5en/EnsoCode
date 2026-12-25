import { describe, expect, it } from 'vitest';
import {
  BrowserTabSleepManager,
  DEFAULT_HIDDEN_TTL_MS,
  DEFAULT_MAX_HIDDEN_VIEWS,
  isTabSleepExempt,
  type TabSleepCandidate,
} from './browserTabSleep';

function makeCandidate(id: string, overrides: Partial<TabSleepCandidate> = {}): TabSleepCandidate {
  return {
    id,
    ownerSessionId: 'conv-1',
    url: `https://example.com/${id}`,
    title: `Title ${id}`,
    favicon: null,
    visible: false,
    audible: false,
    mirrored: false,
    claimedByAgent: false,
    inspectingOrRecording: false,
    ...overrides,
  };
}

describe('isTabSleepExempt', () => {
  it('exempts visible, audible, mirrored, agent-claimed, inspecting/recording, and file preview tabs', () => {
    expect(isTabSleepExempt(makeCandidate('base'))).toBe(false);
    expect(isTabSleepExempt(makeCandidate('vis', { visible: true }))).toBe(true);
    expect(isTabSleepExempt(makeCandidate('aud', { audible: true }))).toBe(true);
    expect(isTabSleepExempt(makeCandidate('pip', { mirrored: true }))).toBe(true);
    expect(isTabSleepExempt(makeCandidate('agent', { claimedByAgent: true }))).toBe(true);
    expect(isTabSleepExempt(makeCandidate('dev', { inspectingOrRecording: true }))).toBe(true);
    expect(
      isTabSleepExempt(makeCandidate('file', { url: 'file:///tmp/demo.html', isFilePreview: true }))
    ).toBe(true);
    expect(isTabSleepExempt(makeCandidate('blank', { url: 'about:blank' }))).toBe(true);
  });
});

describe('BrowserTabSleepManager', () => {
  it('defaults to maxHiddenViews=4 and hiddenTtlMs=10 minutes', () => {
    const manager = new BrowserTabSleepManager();
    expect(manager.maxHiddenViews).toBe(DEFAULT_MAX_HIDDEN_VIEWS);
    expect(manager.maxHiddenViews).toBe(4);
    expect(manager.hiddenTtlMs).toBe(DEFAULT_HIDDEN_TTL_MS);
    expect(manager.hiddenTtlMs).toBe(10 * 60 * 1000);
  });

  it('enforces LRU eviction keeping at most maxHiddenViews recently hidden tabs alive', () => {
    let clock = 1_000;
    const manager = new BrowserTabSleepManager({
      maxHiddenViews: 4,
      hiddenTtlMs: 10 * 60 * 1000,
      now: () => clock,
    });

    const ids = ['t1', 't2', 't3', 't4', 't5', 't6'];
    for (const id of ids) {
      clock += 1_000;
      manager.markHidden(id);
    }

    const candidates = ids.map((id) => makeCandidate(id));
    const toSleep = manager.selectTabsToSleep(candidates);
    expect(toSleep.map((c) => c.id)).toEqual(['t1', 't2']);

    // Switching back to t1 refreshes its recency, so t3 becomes the oldest excess tab
    clock += 1_000;
    manager.markVisible('t1');
    manager.markHidden('t1');
    const afterRefresh = manager.selectTabsToSleep(candidates);
    expect(afterRefresh.map((c) => c.id)).toEqual(['t2', 't3']);
  });

  it('sleeps hidden tabs older than hiddenTtlMs while keeping recent ones alive', () => {
    let clock = 0;
    const manager = new BrowserTabSleepManager({
      maxHiddenViews: 4,
      hiddenTtlMs: 10 * 60 * 1000,
      now: () => clock,
    });

    manager.markHidden('old-tab', 0);
    manager.markHidden('fresh-tab', 5 * 60 * 1000);

    clock = 10 * 60 * 1000 - 1;
    expect(
      manager.selectTabsToSleep([makeCandidate('old-tab'), makeCandidate('fresh-tab')])
    ).toEqual([]);

    clock = 10 * 60 * 1000;
    expect(
      manager
        .selectTabsToSleep([makeCandidate('old-tab'), makeCandidate('fresh-tab')])
        .map((c) => c.id)
    ).toEqual(['old-tab']);
  });

  it('never selects exempt tabs for either TTL or LRU eviction', () => {
    let clock = 0;
    const manager = new BrowserTabSleepManager({
      maxHiddenViews: 1,
      hiddenTtlMs: 60_000,
      now: () => clock,
    });

    for (const id of ['audible', 'mirrored', 'claimed', 'inspecting', 'normal-1', 'normal-2']) {
      clock += 1_000;
      manager.markHidden(id);
    }

    clock = 120_000;
    const candidates = [
      makeCandidate('audible', { audible: true }),
      makeCandidate('mirrored', { mirrored: true }),
      makeCandidate('claimed', { claimedByAgent: true }),
      makeCandidate('inspecting', { inspectingOrRecording: true }),
      makeCandidate('normal-1'),
      makeCandidate('normal-2'),
    ];
    expect(manager.selectTabsToSleep(candidates).map((c) => c.id)).toEqual([
      'normal-1',
      'normal-2',
    ]);
  });

  it('preserves sleeping metadata on sleep and restores tracking on wake', () => {
    let clock = 5_000;
    const manager = new BrowserTabSleepManager({ now: () => clock });
    manager.markHidden('tab-1', 1_000);

    const meta = manager.recordSleeping({
      id: 'tab-1',
      ownerSessionId: 'conv-1',
      url: 'https://example.com/dashboard',
      title: 'Dashboard',
      favicon: 'https://example.com/favicon.ico',
    });

    expect(meta).toEqual({
      id: 'tab-1',
      ownerSessionId: 'conv-1',
      url: 'https://example.com/dashboard',
      title: 'Dashboard',
      favicon: 'https://example.com/favicon.ico',
      sleeping: true,
      sleptAt: 5_000,
      lastVisibleAt: 1_000,
    });
    expect(manager.isSleeping('tab-1')).toBe(true);
    expect(manager.listSleeping('conv-1')).toHaveLength(1);

    clock = 9_000;
    const woken = manager.takeSleeping('tab-1');
    expect(woken?.url).toBe('https://example.com/dashboard');
    expect(manager.isSleeping('tab-1')).toBe(false);
    expect(manager.lastVisibleTime('tab-1')).toBe(9_000);
  });
});
