// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EnsoCard,
  EnsoCardBody,
  EnsoCardFooter,
  EnsoCardHeader,
  EnsoIconButton,
} from './enso-card';

describe('EnsoCard primitives', () => {
  let root: Root | null = null;
  let host: HTMLElement | null = null;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    document.body.innerHTML = '<div id="root"></div>';
    host = document.getElementById('root') as HTMLElement;
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    host = null;
  });

  it('renders action card with header, status pill, body, and footer actions', () => {
    const onApprove = vi.fn();
    act(() => {
      root = createRoot(host as HTMLElement);
      root.render(
        createElement(
          EnsoCard,
          { variant: 'rail', accent: 'pending' },
          createElement(EnsoCardHeader, {
            hasRail: true,
            eyebrow: 'artifact · v10',
            title: 'EnsoCode UI Redesign',
            subtitle: 'Atelier Triage prototype',
            actions: createElement(EnsoIconButton, null, '打开'),
          }),
          createElement(EnsoCardBody, null, 'Body content'),
          createElement(EnsoCardFooter, {
            status: '等待你的评审与批准',
            actions: createElement('button', { type: 'button', onClick: onApprove }, '批准并继续'),
          })
        )
      );
    });

    expect(host?.querySelector('[data-enso-card="rail"]')).toBeTruthy();
    expect(host?.querySelector('[data-enso-accent="pending"]')).toBeTruthy();
    expect(host?.textContent).toContain('等待你的评审与批准');

    const approveButton = Array.from(host?.querySelectorAll('button') ?? []).find((btn) =>
      btn.textContent?.includes('批准并继续')
    );
    act(() => {
      approveButton?.click();
    });
    expect(onApprove).toHaveBeenCalledTimes(1);
  });
});
