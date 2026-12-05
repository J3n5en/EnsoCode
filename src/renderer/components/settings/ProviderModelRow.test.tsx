import type { ModelEntry } from '@shared/types';
import { parseHTML } from 'linkedom';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ProviderModelRow } from './ProviderModelRow';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

/**
 * 模型名称的可见性契约。
 *
 * 渲染层测试跑在 node 环境，没有布局引擎：这里不去断言像素宽度，而是断言
 * 决定「名称能不能看全」的可观察 DOM 事实——文本完整、没有被截断的单行样式
 * （truncate / whitespace-nowrap）、悬停可读全 id。断行位置属于真实布局，
 * 由 PR 的 CDP 截图验收覆盖，这里不锁具体的换行工具类。
 */
const renderRow = (overrides: Partial<ModelEntry> = {}, canOverride = true) =>
  renderToStaticMarkup(
    <ProviderModelRow
      model={{ id: 'chat-model', enabled: true, ...overrides }}
      expanded={false}
      canOverride={canOverride}
      onToggleExpand={vi.fn()}
      onToggleEnabled={vi.fn()}
      onRemove={vi.fn()}
      onChange={vi.fn()}
    />
  );

/** 名称单元格通过 data-slot 暴露，避免测试锁死在具体工具类上。 */
function nameCell(html: string) {
  const { document } = parseHTML(html);
  const cell = document.querySelector('[data-slot="provider-model-id"]');
  expect(cell).not.toBeNull();
  return cell as unknown as { textContent: string; getAttribute: (n: string) => string | null };
}

const LONG_ASCII_ID = `accounts/fireworks/models/${'deepseek-v3-2-instruct-'.repeat(5)}`;
const CJK_ID = '通义千问'.repeat(20);
const SPACED_ID = 'meta llama 4 scout instruct 17b experts 16 x 128';

describe('ProviderModelRow 模型名称不被硬截断', () => {
  it.each([
    ['超长 ascii id', LONG_ASCII_ID],
    ['含中文 id', CJK_ID],
    ['含空格 id', SPACED_ID],
    ['只有一个词 id', 'gpt-5'],
  ])('%s 完整可见且不做单行截断', (_label, id) => {
    const html = renderRow({ id });
    const cell = nameCell(html);
    const classes = (cell.getAttribute('class') ?? '').split(/\s+/);

    expect(cell.textContent).toBe(id);
    expect(classes).not.toContain('truncate');
    expect(classes).not.toContain('whitespace-nowrap');
    // 换行之后行高可能变化，悬停仍给一份完整的 id
    expect(cell.getAttribute('title')).toBe(id);
  });

  it('订阅条目（不可覆盖）同样完整可见', () => {
    const html = renderRow({ id: LONG_ASCII_ID }, false);
    const cell = nameCell(html);
    const classes = (cell.getAttribute('class') ?? '').split(/\s+/);
    expect(cell.textContent).toBe(LONG_ASCII_ID);
    expect(classes).not.toContain('truncate');
    expect(cell.getAttribute('title')).toBe(LONG_ASCII_ID);
  });
});
