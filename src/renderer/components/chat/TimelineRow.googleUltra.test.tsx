import { translate } from '@shared/i18n';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { TimelineItem } from '@/stores/sessions/timeline';
import { TimelineRow } from './TimelineRow';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) => translate('zh', key, params),
  }),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) => select({}),
}));
vi.mock('@/stores/sessions', () => ({ useSessionsStore: () => null }));
vi.mock('./Markdown', () => ({ Markdown: () => null }));

const MONTHLY =
  "429 You've reached your monthly Google AI Ultra allowance in third-party apps. Resets in 12d 4h. Learn more: https://ai.dev/connect";
const BURST = '429 Resource has been exhausted (e.g. check quota).';
const EXHAUSTED =
  '本月 Google AI Ultra 第三方额度已用完（12d 4h 后重置），可以改连 Gemini API key 继续。';

const error = (text: string): TimelineItem => ({ kind: 'error', key: 'e1', text });
const html = (text: string) =>
  renderToStaticMarkup(createElement(TimelineRow, { item: error(text) }));

describe('时间线月度额度错误', () => {
  it('月度额度用完显示改连 Gemini API key 的中文，原文留在 title', () => {
    const markup = html(MONTHLY);
    expect(markup).toContain('data-enso="google-ultra-quota-error"');
    expect(markup).toContain(EXHAUSTED);
    expect(markup).toContain('monthly Google AI Ultra allowance');
    expect(markup).not.toContain('>429 You');
  });

  it('按分钟突发 429 保持原文，不显示月度额度用完', () => {
    const markup = html(BURST);
    expect(markup).toContain(BURST);
    expect(markup).not.toContain('data-enso="google-ultra-quota-error"');
    expect(markup).not.toContain('本月 Google AI Ultra 第三方额度已用完');
  });
});
