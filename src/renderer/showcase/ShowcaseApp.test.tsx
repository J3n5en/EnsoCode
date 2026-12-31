// @vitest-environment jsdom
import './installMockApi';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installMockElectronApi, seedShowcaseStores } from './mockElectronApi';
import { ShowcaseApp } from './ShowcaseApp';
import { ALL_STORIES } from './stories';

describe('Tool Cards Showcase', () => {
  let root: Root | null = null;
  let host: HTMLElement | null = null;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    installMockElectronApi();
    seedShowcaseStores();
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
    document.documentElement.classList.remove('dark');
    host = null;
  });

  it('keeps unique story IDs and at least one variant per story', () => {
    const ids = ALL_STORIES.map((story) => story.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const story of ALL_STORIES) {
      expect(story.variants.length, `${story.id} should have variants`).toBeGreaterThan(0);
    }
  });

  it('renders ShowcaseApp, switches stories, filters by query, and toggles theme/locale', () => {
    act(() => {
      root = createRoot(host as HTMLElement);
      root.render(createElement(ShowcaseApp));
    });

    expect(host?.textContent).toContain('Tool Cards Showcase');

    const clickNav = (id: string) => {
      const button = host?.querySelector<HTMLButtonElement>(`[data-showcase-nav="${id}"]`);
      expect(button, `nav button ${id} should exist`).toBeTruthy();
      act(() => {
        button?.click();
      });
    };

    clickNav('core-bash');
    expect(host?.querySelector('[data-showcase-story="core-bash"]')).toBeTruthy();

    clickNav('card-task-settle');
    expect(host?.querySelector('[data-showcase-story="card-task-settle"]')).toBeTruthy();

    clickNav('extra-task-wrap-up');
    expect(host?.querySelector('[data-showcase-story="extra-task-wrap-up"]')).toBeTruthy();

    clickNav('picker-model');
    expect(host?.querySelector('[data-showcase-story="picker-model"]')).toBeTruthy();

    clickNav('sidebar-main');
    expect(host?.querySelector('[data-showcase-story="sidebar-main"]')).toBeTruthy();

    clickNav('settings-general-appearance');
    expect(host?.querySelector('[data-showcase-story="settings-general-appearance"]')).toBeTruthy();

    const themeButton = host?.querySelector<HTMLButtonElement>('[aria-label="切换深浅色主题"]');
    act(() => {
      themeButton?.click();
    });
    expect(document.documentElement.classList.contains('dark')).toBe(true);

    const localeButton = host?.querySelector<HTMLButtonElement>('[aria-label="切换语言"]');
    act(() => {
      localeButton?.click();
    });
    expect(localeButton?.textContent).toContain('EN');
  });

  it('renders every story and every variant without any sync or async error boundary failures', async () => {
    act(() => {
      root = createRoot(host as HTMLElement);
      root.render(createElement(ShowcaseApp));
    });

    const failures: string[] = [];
    for (const story of ALL_STORIES) {
      const nav = host?.querySelector<HTMLButtonElement>(`[data-showcase-nav="${story.id}"]`);
      expect(nav, `missing nav button for ${story.id}`).toBeTruthy();
      await act(async () => {
        nav?.click();
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
      const errors = host?.querySelectorAll('[data-showcase-error]') ?? [];
      for (const el of errors) {
        failures.push(
          `${el.getAttribute('data-showcase-error')}: ${(el.textContent ?? '').trim()}`
        );
      }
    }
    expect(failures).toEqual([]);
  });
});
