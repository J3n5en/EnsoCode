import { GOOGLE_AI_ULTRA_NOTICE, GOOGLE_AI_ULTRA_TERMS_URL } from '@shared/providers/googleAiUltra';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { GoogleAiUltraNotice } from './GoogleAiUltraNotice';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

describe('Google AI Ultra 知情提示', () => {
  // renderToStaticMarkup 会把英文撇号转义成 &#x27;，比对文案前还原
  const html = renderToStaticMarkup(<GoogleAiUltraNotice />).replaceAll('&#x27;', "'");

  it('说明额度来自计划、7 天后要重登', () => {
    expect(html).toContain(GOOGLE_AI_ULTRA_NOTICE.allowance);
    expect(html).toContain(GOOGLE_AI_ULTRA_NOTICE.relogin);
  });

  it('Unpaid Services 条款可点：Google 会记录并审阅 prompt 与回复', () => {
    expect(html).toContain(GOOGLE_AI_ULTRA_NOTICE.terms);
    expect(html).toContain(`href="${GOOGLE_AI_ULTRA_TERMS_URL}"`);
    expect(html).toContain('target="_blank"');
  });
});
