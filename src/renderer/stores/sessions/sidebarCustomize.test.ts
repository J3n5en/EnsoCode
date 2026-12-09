import type { Project } from '@shared/types';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SIDEBAR_CUSTOMIZE,
  type SidebarCustomizeState,
} from '@/stores/settings/sidebarCustomizeStorage';
import {
  buildInboxSections,
  buildLocationSections,
  buildStatusSections,
  type CustomizeConversation,
  computeConversationSubtitle,
  effectiveGroupBy,
  filterSidebarConversationIds,
  isConversationInboxResolved,
  isSortLocked,
  projectViewConversationIds,
  sortConversationIds,
  sortProjectsByPreference,
  toggleInboxResolution,
  unreadConversationIds,
} from './sidebarCustomize';

const DAY_MS = 86_400_000;
const NOW = 1_700_000_000_000;

function makeConv(
  id: string,
  overrides: Partial<CustomizeConversation> = {}
): CustomizeConversation {
  return {
    id,
    projectId: 'p-local',
    createdAt: NOW - DAY_MS,
    lastActiveAt: NOW - 1000,
    messages: [],
    status: 'idle',
    ...overrides,
  };
}

const LOCAL_PROJECT: Project = { id: 'p-local', name: 'LocalApp', path: '/local' };
const SSH_PROJECT: Project = {
  id: 'p-ssh',
  name: 'RemoteApp',
  path: '/remote',
  kind: 'ssh',
  sshHost: 'devbox',
};
const SCRATCH_PROJECT: Project = { id: 'p-scratch', name: 'Scratch', path: '', kind: 'scratch' };

describe('sidebarCustomize pure selectors', () => {
  it('falls back location grouping to project when no remote environment exists', () => {
    expect(effectiveGroupBy({ groupBy: 'location' }, false)).toBe('project');
    expect(effectiveGroupBy({ groupBy: 'location' }, true)).toBe('location');
  });

  it('locks sort when grouped by status or in inbox mode', () => {
    expect(isSortLocked({ groupBy: 'status', inboxMode: false, archivedOnly: false }, false)).toBe(
      true
    );
    expect(isSortLocked({ groupBy: 'project', inboxMode: true, archivedOnly: false }, false)).toBe(
      true
    );
    expect(isSortLocked({ groupBy: 'project', inboxMode: true, archivedOnly: true }, false)).toBe(
      false
    );
  });

  it('filters archivedOnly exclusively and disables other filters in archived mode', () => {
    const projectsById = new Map<string, Project>([
      [LOCAL_PROJECT.id, LOCAL_PROJECT],
      [SSH_PROJECT.id, SSH_PROJECT],
      [SCRATCH_PROJECT.id, SCRATCH_PROJECT],
    ]);
    const conversations: Record<string, CustomizeConversation> = {
      activeRecent: makeConv('activeRecent', { lastActiveAt: NOW - 1000 }),
      activeOld: makeConv('activeOld', { lastActiveAt: NOW - 20 * DAY_MS }),
      archivedOld: makeConv('archivedOld', { archived: true, lastActiveAt: NOW - 30 * DAY_MS }),
      scratch: makeConv('scratch', { projectId: 'p-scratch', lastActiveAt: NOW - 500 }),
      secretary: makeConv('secretary', {
        secretaryOrigin: { secretaryConversationId: 'sec-1' },
        lastActiveAt: NOW - 500,
      }),
      ssh: makeConv('ssh', { projectId: 'p-ssh', lastActiveAt: NOW - 500 }),
    };
    const order = Object.keys(conversations);

    expect(
      filterSidebarConversationIds({
        order,
        conversations,
        projectsById,
        archivedProjectIds: new Set(),
        state: {
          archivedOnly: true,
          lastActivityDays: 7,
          environmentFilter: 'ssh:devbox',
          showSecretary: false,
          showScratch: false,
        },
        now: NOW,
      })
    ).toEqual(['archivedOld']);

    expect(
      filterSidebarConversationIds({
        order,
        conversations,
        projectsById,
        archivedProjectIds: new Set(),
        state: {
          archivedOnly: false,
          lastActivityDays: 7,
          environmentFilter: 'all',
          showSecretary: false,
          showScratch: false,
        },
        now: NOW,
      })
    ).toEqual(['activeRecent', 'ssh']);

    expect(
      filterSidebarConversationIds({
        order,
        conversations,
        projectsById,
        archivedProjectIds: new Set(),
        state: {
          archivedOnly: false,
          lastActivityDays: 0,
          environmentFilter: 'ssh:devbox',
          showSecretary: true,
          showScratch: true,
        },
        now: NOW,
      })
    ).toEqual(['ssh']);
  });

  it('builds status buckets and omits empty buckets', () => {
    const conversations: Record<string, CustomizeConversation> = {
      ask: makeConv('ask', { pendingAsks: [{ requestId: 'r1' }] }),
      run: makeConv('run', { status: 'running' }),
      unread: makeConv('unread', { unread: true }),
      idle: makeConv('idle'),
    };
    const buckets = buildStatusSections(Object.keys(conversations), conversations, new Set());
    expect(buckets.map((b) => [b.id, b.ids])).toEqual([
      ['status-needs-input', ['ask']],
      ['status-running', ['run']],
      ['status-unread', ['unread']],
      ['status-idle', ['idle']],
    ]);

    const onlyIdle = buildStatusSections(['idle'], conversations, new Set());
    expect(onlyIdle.map((b) => b.id)).toEqual(['status-idle']);
  });

  it('builds inbox sections with working fold, manual resolve, and auto-resolve threshold', () => {
    const conversations: Record<string, CustomizeConversation> = {
      fresh: makeConv('fresh', { lastActiveAt: NOW - DAY_MS, lastUserPromptAt: NOW - DAY_MS }),
      running: makeConv('running', { status: 'running', lastActiveAt: NOW - 100 }),
      manualResolved: makeConv('manualResolved', { lastActiveAt: NOW - 2 * DAY_MS }),
      reopenedAfterResolve: makeConv('reopenedAfterResolve', { lastActiveAt: NOW - 100 }),
      autoResolved: makeConv('autoResolved', { lastActiveAt: NOW - 5 * DAY_MS }),
    };

    const sections = buildInboxSections(
      Object.keys(conversations),
      conversations,
      new Set(),
      {
        inboxFoldWorking: true,
        inboxAutoResolveDays: 3,
        inboxResolvedAt: {
          manualResolved: NOW - DAY_MS,
          reopenedAfterResolve: NOW - 5000,
        },
        inboxReopenedAt: {},
      },
      NOW
    );

    expect(sections.map((s) => [s.id, s.ids])).toEqual([
      ['inbox-inbox', ['reopenedAfterResolve', 'fresh']],
      ['inbox-working', ['running']],
      ['inbox-resolved', ['manualResolved', 'autoResolved']],
    ]);
  });

  it('sorts conversations by last_prompt vs last_updated vs manual', () => {
    const conversations: Record<string, CustomizeConversation> = {
      a: makeConv('a', { lastActiveAt: 300, lastUserPromptAt: 100 }),
      b: makeConv('b', { lastActiveAt: 200, lastUserPromptAt: 400 }),
      c: makeConv('c', { lastActiveAt: 100, lastUserPromptAt: 250 }),
    };
    expect(sortConversationIds(['a', 'b', 'c'], conversations, 'last_updated')).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(sortConversationIds(['a', 'b', 'c'], conversations, 'last_prompt')).toEqual([
      'b',
      'c',
      'a',
    ]);
    expect(sortConversationIds(['a', 'b', 'c'], conversations, 'manual', ['c', 'a'])).toEqual([
      'c',
      'a',
      'b',
    ]);
  });

  it('sorts projects by last_prompt and groups by location', () => {
    const projects = [LOCAL_PROJECT, SSH_PROJECT];
    const projectsById = new Map(projects.map((p) => [p.id, p]));
    const conversations: Record<string, CustomizeConversation> = {
      l1: makeConv('l1', { projectId: 'p-local', lastActiveAt: 500, lastUserPromptAt: 100 }),
      s1: makeConv('s1', { projectId: 'p-ssh', lastActiveAt: 200, lastUserPromptAt: 600 }),
    };
    expect(
      sortProjectsByPreference(projects, ['l1', 's1'], conversations, 'last_prompt').map(
        (p) => p.id
      )
    ).toEqual(['p-ssh', 'p-local']);

    const locSections = buildLocationSections(
      ['l1', 's1'],
      conversations,
      projects,
      projectsById,
      'last_updated',
      []
    );
    expect(locSections.map((s) => [s.label, s.ids])).toEqual([
      ['This Computer', ['l1']],
      ['devbox', ['s1']],
    ]);
  });

  it('computes subtitle contextually based on grouping and worktree', () => {
    const conv = makeConv('c1', {
      projectId: 'p-ssh',
      worktree: { path: '/wt', branch: 'feat/menu' },
    });
    expect(
      computeConversationSubtitle({
        conversation: conv,
        project: SSH_PROJECT,
        groupBy: 'project',
        showSubtitle: true,
        inboxActive: false,
      })
    ).toBe('feat/menu');

    expect(
      computeConversationSubtitle({
        conversation: conv,
        project: SSH_PROJECT,
        groupBy: 'status',
        showSubtitle: true,
        inboxActive: false,
      })
    ).toBe('RemoteApp · feat/menu · devbox');

    expect(
      computeConversationSubtitle({
        conversation: conv,
        project: SSH_PROJECT,
        groupBy: 'status',
        showSubtitle: false,
        inboxActive: false,
      })
    ).toBeUndefined();
  });

  it('collects only unarchived root unread conversations', () => {
    const conversations: Record<string, CustomizeConversation> = {
      u1: makeConv('u1', { unread: true }),
      uArchived: makeConv('uArchived', { unread: true, archived: true }),
      uChild: makeConv('uChild', { unread: true, parentId: 'u1' }),
      read: makeConv('read', { unread: false }),
    };
    expect(unreadConversationIds(Object.keys(conversations), conversations)).toEqual(['u1']);
    expect(DEFAULT_SIDEBAR_CUSTOMIZE.showSubtitle).toBe(false);
  });

  it('keeps filtered-out conversations in the project removal set', () => {
    const conversations: Record<string, CustomizeConversation> = {
      recent: makeConv('recent', { lastActiveAt: NOW - DAY_MS }),
      old: makeConv('old', { lastActiveAt: NOW - 30 * DAY_MS }),
    };
    const filtered = filterSidebarConversationIds({
      order: ['recent', 'old'],
      conversations,
      projectsById: new Map([[LOCAL_PROJECT.id, LOCAL_PROJECT]]),
      archivedProjectIds: new Set(),
      state: { ...DEFAULT_SIDEBAR_CUSTOMIZE, lastActivityDays: 7 },
      now: NOW,
    });
    const view = projectViewConversationIds(['recent', 'old'], new Set(filtered), true);
    expect(view.shown).toEqual(['recent']);
    expect(view.removable).toEqual(['recent', 'old']);

    const unfiltered = projectViewConversationIds(['recent', 'old'], new Set(filtered), false);
    expect(unfiltered.shown).toEqual(['recent', 'old']);
    expect(unfiltered.removable).toEqual(['recent', 'old']);
  });

  it('moves an auto-resolved conversation back to the inbox and lets it auto-resolve later', () => {
    const stale = makeConv('stale', { lastActiveAt: NOW - 5 * DAY_MS });
    const conversations: Record<string, CustomizeConversation> = { stale };
    const resolvedAt = (state: SidebarCustomizeState, now: number) =>
      isConversationInboxResolved('stale', stale, conversations, new Set(), state, now);

    let state: SidebarCustomizeState = { ...DEFAULT_SIDEBAR_CUSTOMIZE, inboxAutoResolveDays: 3 };
    expect(resolvedAt(state, NOW)).toBe(true);

    state = toggleInboxResolution(state, 'stale', true, NOW);
    expect(resolvedAt(state, NOW)).toBe(false);
    expect(resolvedAt(state, NOW + 4 * DAY_MS)).toBe(true);

    state = toggleInboxResolution(state, 'stale', false, NOW + DAY_MS);
    expect(resolvedAt(state, NOW + DAY_MS)).toBe(true);
  });
});
