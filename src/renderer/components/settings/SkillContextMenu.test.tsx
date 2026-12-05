import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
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
    ContextMenuItem: ({
      children,
      onClick,
      ...rest
    }: { children?: React.ReactNode; onClick: () => void } & Record<string, unknown>) => (
      <button type="button" onClick={onClick} {...rest}>
        {children}
      </button>
    ),
  };
});

let root: Root;
let container: HTMLElement;

const entries: SkillMenuItem[] = [
  { id: 'copySlug', label: 'Copy slug' },
  { id: 'copyPath', label: 'Copy Path' },
  { id: 'preview', label: 'Preview SKILL.md' },
  { id: 'reveal', label: 'Reveal in Finder' },
];

describe('SkillContextMenu', () => {
  it('按 skillMenuItems 给的顺序画条目，点条目把 id 交给回调', async () => {
    const dom = parseHTML('<html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = dom.document.getElementById('root') as unknown as HTMLElement;
    root = createRoot(container);
    const actions: string[] = [];
    await act(async () =>
      root.render(
        <SkillContextMenu entries={entries} onAction={(id) => actions.push(id)}>
          <div>row</div>
        </SkillContextMenu>
      )
    );

    const rendered = [...container.querySelectorAll('[data-skill-menu-action]')].map((item) =>
      item.getAttribute('data-skill-menu-action')
    );
    expect(rendered).toEqual(['copySlug', 'copyPath', 'preview', 'reveal']);
    expect(container.textContent).toContain('row');

    for (const id of ['copySlug', 'copyPath', 'preview', 'reveal']) {
      const item = container.querySelector(`[data-skill-menu-action="${id}"]`);
      await act(async () => {
        item?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
    }
    expect(actions).toEqual(['copySlug', 'copyPath', 'preview', 'reveal']);

    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });
});
