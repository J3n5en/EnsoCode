import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { SkillMenuItem } from '@/lib/skillMenu';
import { SkillContextMenu } from './SkillContextMenu';

vi.mock('@/components/ui/context-menu', () => {
  const Wrap = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    ContextMenu: Wrap,
    ContextMenuPopup: Wrap,
    ContextMenuSeparator: () => <hr />,
    ContextMenuTrigger: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
    ContextMenuItem: ({ children, ...rest }: { children?: React.ReactNode }) => (
      <i {...rest}>{children}</i>
    ),
  };
});

function render(entries: SkillMenuItem[]): string {
  return renderToStaticMarkup(
    <SkillContextMenu entries={entries} onAction={() => undefined}>
      <div>row</div>
    </SkillContextMenu>
  );
}

describe('SkillContextMenu', () => {
  it('按 skillMenuItems 给的顺序画条目，动作 id 落在 data 属性上', () => {
    const html = render([
      { id: 'copySlug', label: 'Copy slug' },
      { id: 'copyPath', label: 'Copy Path' },
      { id: 'preview', label: 'Preview SKILL.md' },
      { id: 'reveal', label: 'Reveal in Finder' },
    ]);
    expect([...html.matchAll(/data-skill-menu-action="([^"]+)"/g)].map((m) => m[1])).toEqual([
      'copySlug',
      'copyPath',
      'preview',
      'reveal',
    ]);
    expect(html).toContain('Copy slug');
    expect(html).toContain('Preview SKILL.md');
  });
});
