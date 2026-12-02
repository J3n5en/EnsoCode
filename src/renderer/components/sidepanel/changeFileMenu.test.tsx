import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ChangeFileMenuEntry } from '@/lib/changeFileActions';
import { ChangeFileMenu } from './changeFileMenu';

vi.mock('@/components/ui/context-menu', () => {
  const Wrap = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    ContextMenu: Wrap,
    ContextMenuPopup: Wrap,
    ContextMenuSeparator: () => <hr />,
    ContextMenuTrigger: () => null,
    // 真实组件把 variant 映射成 data-variant，桩保持同一契约
    ContextMenuItem: ({
      children,
      variant = 'default',
      ...rest
    }: {
      children?: React.ReactNode;
      variant?: string;
    } & Record<string, unknown>) => (
      <i data-variant={variant} {...rest}>
        {children}
      </i>
    ),
  };
});

function render(entries: ChangeFileMenuEntry[]): string {
  return renderToStaticMarkup(
    <ChangeFileMenu entries={entries} onAction={() => undefined}>
      <button type="button">row</button>
    </ChangeFileMenu>
  );
}

function actions(html: string): (string | null)[] {
  return [...html.matchAll(/data-change-file-action="([^"]+)"/g)].map((match) => match[1]);
}

describe('ChangeFileMenu', () => {
  it('按 changeFileMenuItems 给的顺序画条目，分隔线单独渲染', () => {
    const html = render([
      { id: 'toggle', label: 'Collapse diff' },
      'separator',
      { id: 'copyPath', label: 'Copy Path' },
      { id: 'discard', label: 'Discard changes', variant: 'destructive' },
    ] satisfies ChangeFileMenuEntry[]);
    expect(actions(html)).toEqual(['toggle', 'copyPath', 'discard']);
    expect(html.match(/<hr\/>/g)).toHaveLength(1);
    expect(html).toContain('Collapse diff');
    expect(html).toContain('Copy Path');
  });

  it('危险项带 destructive 变体，普通项不带', () => {
    const html = render([
      { id: 'copyName', label: 'Copy file name' },
      { id: 'discard', label: 'Delete file', variant: 'destructive' },
    ]);
    const destructive = [...html.matchAll(/<i ([^>]*)>/g)].map((match) => [
      /data-change-file-action="([^"]+)"/.exec(match[1])?.[1],
      match[1].includes('data-variant="destructive"'),
    ]);
    expect(destructive).toEqual([
      ['copyName', false],
      ['discard', true],
    ]);
  });
});
