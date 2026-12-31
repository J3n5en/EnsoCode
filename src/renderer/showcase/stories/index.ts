import type { StoryEntry } from '../types';
import { CORE_TOOL_STORIES } from './coreTools';
import { DESIGN_SYSTEM_STORIES } from './designSystem';
import { PICKERS_AND_BARS_STORIES } from './pickersAndBars';
import { SETTINGS_PAGE_STORIES } from './settingsPages';
import { SIDEBAR_AND_PANELS_STORIES } from './sidebarAndPanels';
import { STRUCTURED_CARD_STORIES } from './structuredCards';
import { TIMELINE_AND_EXTRA_STORIES } from './timelineCards';

export const ALL_STORIES: readonly StoryEntry[] = [
  ...DESIGN_SYSTEM_STORIES,
  ...CORE_TOOL_STORIES,
  ...STRUCTURED_CARD_STORIES,
  ...TIMELINE_AND_EXTRA_STORIES,
  ...PICKERS_AND_BARS_STORIES,
  ...SIDEBAR_AND_PANELS_STORIES,
  ...SETTINGS_PAGE_STORIES,
];

export function findStoryById(id: string | null | undefined): StoryEntry | undefined {
  if (!id) return undefined;
  return ALL_STORIES.find((story) => story.id === id);
}
