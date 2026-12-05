import { parseHTML } from 'linkedom';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/search/WorkspaceSearchDialog', () => ({
  WorkspaceSearchDialog: ({ open }: { open: boolean }) =>
    createElement('div', { 'data-dialog': 'search', 'data-open': String(open) }),
}));
vi.mock('@/components/secretary/SessionPeekDialog', () => ({
  SessionPeekDialog: () => createElement('div', { 'data-dialog': 'peek' }),
}));
vi.mock('@/components/nodes/PairNodeDialog', () => ({
  PairNodeDialog: ({ open }: { open: boolean }) =>
    createElement('div', { 'data-dialog': 'pair', 'data-open': String(open) }),
}));

import { AppTransientDialogs } from './appTransientDialogs';

let root: Root;
let container: HTMLElement;

const dialogs = () => ({
  search: container.querySelector('[data-dialog="search"]'),
  peek: container.querySelector('[data-dialog="peek"]'),
  pair: container.querySelector('[data-dialog="pair"]'),
});

async function render(node: ReactNode) {
  await act(async () => {
    root.render(node);
  });
}

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = dom.document.getElementById('root') as HTMLElement;
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
});

describe('AppTransientDialogs', () => {
  it('keeps search, peek and pair dialogs mounted after they close so exit animations can run', async () => {
    const props = {
      searchOpen: false,
      onSearchOpenChange: () => {},
      sessionPeekOpen: false,
      pairDialogOpen: false,
      onPairOpenChange: () => {},
    };
    await render(<AppTransientDialogs {...props} />);
    expect(dialogs()).toEqual({ search: null, peek: null, pair: null });

    await render(<AppTransientDialogs {...props} searchOpen sessionPeekOpen pairDialogOpen />);
    expect(dialogs().search?.getAttribute('data-open')).toBe('true');
    expect(dialogs().peek).not.toBeNull();
    expect(dialogs().pair?.getAttribute('data-open')).toBe('true');

    await render(<AppTransientDialogs {...props} />);
    expect(dialogs().search?.getAttribute('data-open')).toBe('false');
    expect(dialogs().peek).not.toBeNull();
    expect(dialogs().pair?.getAttribute('data-open')).toBe('false');
  });
});
