import type { ContextOccupancy } from '@shared/types/agent';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ContextInspector } from './ContextInspector';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params?.[name] ?? '')),
  }),
}));
vi.mock('@/lib/sidePanelDock', () => ({ openSidePanelFile: vi.fn() }));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: (select: (state: object) => unknown) => select({ conversations: {} }),
}));

const occupancy = {
  buckets: {},
  used: 1000,
  estimated: true,
  compactedMessageCount: 0,
  compactionModelMismatch: false,
  contextWindow: 200_000,
} as unknown as ContextOccupancy;

const render = (props: Record<string, unknown>) =>
  renderToStaticMarkup(createElement(ContextInspector, { occupancy, ...props }));

describe('ContextInspector 本步输入', () => {
  it('显示缓存复用与新增占比，双色条按占比分宽', () => {
    const html = render({
      inputSplit: { reused: 920, fresh: 80, reusedPercent: 92, freshPercent: 8 },
    });
    expect(html).toContain('This step input');
    expect(html).toContain('Cache reuse 92% · New 8%');
    expect(html).toContain('width:92%');
    expect(html).toContain('width:8%');
  });

  it('没有本步用量时整块不显示', () => {
    expect(render({})).not.toContain('This step input');
  });
});

describe('ContextInspector 压缩次数', () => {
  it('没压缩过显示「未压缩」', () => {
    expect(render({ occupancy: { ...occupancy, compactionCount: 0 } })).toContain('Not compacted');
  });

  it('今天压缩过只显示时分', () => {
    const today = new Date();
    today.setHours(9, 5, 0, 0);
    const html = render({
      occupancy: { ...occupancy, compactionCount: 3, lastCompactionAt: today.getTime() },
    });
    expect(html).toContain('Compacted 3 times · last 09:05');
  });

  it('不是今天时带月-日', () => {
    const html = render({
      occupancy: {
        ...occupancy,
        compactionCount: 2,
        lastCompactionAt: new Date(2024, 0, 3, 14, 7).getTime(),
      },
    });
    expect(html).toContain('Compacted 2 times · last 01-03 14:07');
  });

  it('旧快照没有压缩次数时不显示这一行', () => {
    const html = render({});
    expect(html).not.toContain('Not compacted');
    expect(html).not.toContain('Compacted');
  });
});
