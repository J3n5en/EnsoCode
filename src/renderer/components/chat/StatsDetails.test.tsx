import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CostDetail, ThroughputDetail } from './StatsDetails';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params?.[name] ?? '')),
  }),
}));

describe('ThroughputDetail', () => {
  it('平均/峰值/最近一行，两个以上采样画曲线并标注步数', () => {
    const html = renderToStaticMarkup(
      createElement(ThroughputDetail, {
        throughput: { avg: 45.2, peak: 80, latest: 50, samples: [30, 80, 50] },
      })
    );
    expect(html).toContain('Avg 45.2 · Peak 80 · Latest 50 tok/s');
    expect(html).toContain('data-slot="throughput-sparkline"');
    expect(html).toContain('Last 3 steps · excludes first-token wait');
    // 峰值点与最近点各一个
    expect(html.match(/<circle/g)).toHaveLength(2);
  });

  it('不足两个采样不画曲线；缺的部分不显示', () => {
    const html = renderToStaticMarkup(
      createElement(ThroughputDetail, { throughput: { avg: 12, samples: [] } })
    );
    expect(html).toContain('Avg 12 tok/s');
    expect(html).not.toContain('Peak');
    expect(html).not.toContain('<svg');
    expect(html).toContain('Excludes first-token wait');
  });

  it('最近一步就是峰值时只画一个点', () => {
    const html = renderToStaticMarkup(
      createElement(ThroughputDetail, {
        throughput: { avg: 40, peak: 60, latest: 60, samples: [20, 60] },
      })
    );
    expect(html.match(/<circle/g)).toHaveLength(1);
  });
});

describe('CostDetail', () => {
  it('显示参考费用与口径说明', () => {
    const html = renderToStaticMarkup(createElement(CostDetail, { costUsd: 0.004 }));
    expect(html).toContain('Est. cost ≈ &lt; $0.01');
    expect(html).toContain('Estimated at list prices');
  });
});
