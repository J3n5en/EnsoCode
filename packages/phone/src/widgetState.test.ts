import { withChildBackground } from '@shared/pair/sessionActivity';
import { describe, expect, it } from 'vitest';
import {
  buildWidgetSnapshotFromCatalog,
  DeskWidgetTracker,
  takeWidgetAvatarsToPush,
  type WidgetCatalogEntry,
  widgetSecretaryAvatarFileName,
} from './widgetState';

const entry = (over: Partial<WidgetCatalogEntry>): WidgetCatalogEntry => ({
  id: 's1',
  title: '会话',
  projectName: 'proj',
  projectId: 'p',
  status: 'idle',
  updatedAt: 10,
  ...over,
});

const snapshot = (catalog: WidgetCatalogEntry[]) =>
  buildWidgetSnapshotFromCatalog({
    deviceLabel: 'Mac',
    connectionState: 'online',
    transport: 'relay',
    rttMs: null,
    catalog,
    activeId: null,
    now: 1000,
  });

describe('buildWidgetSnapshotFromCatalog 活跃态与桌面一致', () => {
  it('回合结束但后台任务在跑：不是已完成，灵动岛继续显示等待后台任务', () => {
    const snap = snapshot([entry({ backgroundRunning: true })]);
    expect(snap).toMatchObject({
      runningCount: 1,
      activeSessionId: 's1',
      activeStatus: 'background',
      activeDetail: '等待后台任务',
    });
    expect(snap.sessions[0]?.status).toBe('background');
  });

  it('旧桌面没有 backgroundRunning：目录里 coworker 子会话在跑，父会话算等后台', () => {
    const snap = snapshot(
      withChildBackground([
        entry({ id: 'p1' }),
        entry({ id: 'p1::c', parentId: 'p1', status: 'running' }),
      ])
    );
    expect(snap.activeStatus).toBe('background');
    expect(snap.sessions.map((s) => [s.id, s.status])).toEqual([['p1', 'background']]);
  });

  it('自身在跑优先于等后台', () => {
    const snap = snapshot([
      entry({ id: 'bg', backgroundRunning: true, updatedAt: 20 }),
      entry({ id: 'run', status: 'running', updatedAt: 5 }),
    ]);
    expect(snap).toMatchObject({
      runningCount: 2,
      activeStatus: 'running',
      activeSessionId: 'run',
    });
  });

  it('只等提醒：灵动岛收起，但状态是等待提醒而不是已完成', () => {
    const snap = snapshot([entry({ parked: 'reminder' })]);
    expect(snap).toMatchObject({
      runningCount: 0,
      pendingCount: 0,
      activeStatus: 'reminder',
      activeDetail: '等待提醒',
    });
    expect(snap.sessions[0]?.status).toBe('reminder');
  });

  it('真正收尾才是空闲', () => {
    const snap = snapshot([entry({ backgroundRunning: false })]);
    expect(snap).toMatchObject({ runningCount: 0, activeStatus: 'idle' });
    expect(snap.sessions[0]?.status).toBe('idle');
  });
});

describe('DeskWidgetTracker 后台任务', () => {
  const event = (e: object) => JSON.stringify([e]);
  const identity = { sessionId: 's1' };
  const build = (tracker: DeskWidgetTracker) =>
    tracker.buildSnapshot({
      deviceLabel: 'Mac',
      connectionState: 'online',
      transport: '',
      rttMs: null,
      now: 1,
    });

  it('回合结束时后台任务仍在跑 → 等后台；任务结束后才空闲', () => {
    const tracker = new DeskWidgetTracker();
    tracker.applyAgentEventPayload(event({ type: 'status', identity, status: 'running' }));
    tracker.applyAgentEventPayload(
      event({ type: 'task-started', identity, task: { taskId: 't1', status: 'running' } })
    );
    tracker.applyAgentEventPayload(event({ type: 'status', identity, status: 'idle' }));
    tracker.applyAgentEventPayload(event({ type: 'turn-completed', identity }));
    expect(build(tracker)).toMatchObject({ activeStatus: 'background', runningCount: 1 });

    expect(
      tracker.applyAgentEventPayload(
        event({ type: 'task-ended', identity, taskId: 't1', status: 'done' })
      )
    ).toBe(true);
    expect(build(tracker)).toMatchObject({ activeStatus: 'idle', runningCount: 0 });
  });

  it('快照带回运行中的后台任务与子代理', () => {
    const tracker = new DeskWidgetTracker();
    tracker.applyAgentEventPayload(
      event({
        type: 'snapshot',
        sessions: [
          {
            identity,
            status: 'idle',
            backgroundTasks: [{ taskId: 't1', status: 'done' }],
            subagents: [{ id: 'a1', status: 'running' }],
          },
        ],
      })
    );
    expect(build(tracker).activeStatus).toBe('background');
    tracker.applyAgentEventPayload(
      event({ type: 'subagent-update', identity, agent: { id: 'a1', status: 'completed' } })
    );
    expect(build(tracker).activeStatus).toBe('idle');
  });
});

describe('DeskWidgetTracker 秘书快捷头像聚合', () => {
  const build = (tracker: DeskWidgetTracker) =>
    tracker.buildSnapshot({
      deviceLabel: 'Mac',
      connectionState: 'online',
      transport: 'direct',
      rttMs: 10,
      now: 1000,
    });

  it('未收到秘书列表前 secretaries 省略；收到后按 order 排序截断前 4 个并合并状态与未读', () => {
    const tracker = new DeskWidgetTracker();
    expect(build(tracker).secretaries).toBeUndefined();

    tracker.ingestSettingsJson(
      JSON.stringify({
        'enso-settings': { state: { secretaryEnabled: true, projects: [] } },
      })
    );
    tracker.ingestConversationsJson(
      JSON.stringify({
        seq: 1,
        value: {
          state: {
            conversations: {
              c1: {
                id: 'c1',
                projectId: 'proj-sec-2',
                title: '秘书对话',
                unread: true,
                updatedAt: 500,
              },
              c2: {
                id: 'c2',
                projectId: 'proj-sec-1',
                title: '归档对话',
                unread: true,
                archived: true,
              },
            },
          },
        },
      })
    );
    expect(
      tracker.ingestSecretaryListJson(
        JSON.stringify([
          {
            id: 's-5',
            projectId: 'proj-sec-5',
            name: '五号',
            avatar: { color: '#111111' },
            order: 5,
          },
          {
            id: 's-2',
            projectId: 'proj-sec-2',
            name: '运维',
            avatar: { color: '#2f9e75', imageVersion: 3, imageHash: 'abcd1234' },
            order: 2,
          },
          {
            id: 'default',
            projectId: 'proj-sec-1',
            name: '小圆',
            avatar: { color: '#7c5cff' },
            order: 0,
          },
          { id: 's-3', projectId: 'proj-sec-3', name: '设计', avatar: null, order: 3 },
          {
            id: 's-4',
            projectId: 'proj-sec-4',
            name: '文档',
            avatar: { color: 'bad-color' },
            order: 4,
          },
        ])
      )
    ).toBe(true);

    expect(
      tracker.ingestSecretaryStateJson(
        JSON.stringify({
          __ensoCached: {
            h: 'h1',
            v: {
              secretaryId: 'default',
              enabled: true,
              projectId: 'proj-sec-1',
              profile: {
                name: '小圆Pro',
                avatar: { color: '#c2553f', imageVersion: 2, imageHash: 'deadbeef' },
              },
              board: {
                needsYou: [{ kind: 'proposal' }],
                running: [
                  { kind: 'session', state: 'running' },
                  { kind: 'session', state: 'queued' },
                ],
              },
            },
          },
        })
      )
    ).toBe(true);

    const snap = build(tracker);
    expect(snap.secretaries).toEqual([
      {
        id: 'default',
        name: '小圆Pro',
        avatarColor: '#c2553f',
        avatarFile: widgetSecretaryAvatarFileName('default', 2, 'deadbeef'),
        needsYou: 1,
        running: 1,
        unread: false,
      },
      {
        id: 's-2',
        name: '运维',
        avatarColor: '#2f9e75',
        avatarFile: widgetSecretaryAvatarFileName('s-2', 3, 'abcd1234'),
        needsYou: 0,
        running: 0,
        unread: true,
      },
      {
        id: 's-3',
        name: '设计',
        avatarColor: '#7c5cff',
        avatarFile: null,
        needsYou: 0,
        running: 0,
        unread: false,
      },
      {
        id: 's-4',
        name: '文档',
        avatarColor: '#7c5cff',
        avatarFile: null,
        needsYou: 0,
        running: 0,
        unread: false,
      },
    ]);

    expect(tracker.avatarSpecs()).toEqual([
      {
        secretaryId: 'default',
        fileName: 'sec-default-v2-deadbeef.img',
        localImageUrl: 'local-image://secretary-avatar/avatar.png?v=2&h=deadbeef&s=default',
      },
      {
        secretaryId: 's-2',
        fileName: 'sec-s-2-v3-abcd1234.img',
        localImageUrl: 'local-image://secretary-avatar/avatar.png?v=3&h=abcd1234&s=s-2',
      },
    ]);
  });

  it('关闭秘书总开关后明确下发空列表清空小组件秘书栏', () => {
    const tracker = new DeskWidgetTracker();
    tracker.ingestSecretaryListJson(
      JSON.stringify([{ id: 'default', projectId: 'p1', name: '小圆', avatar: null, order: 0 }])
    );
    expect(build(tracker).secretaries).toHaveLength(1);

    tracker.ingestSettingsJson(
      JSON.stringify({ 'enso-settings': { state: { secretaryEnabled: false, projects: [] } } })
    );
    expect(build(tracker).secretaries).toEqual([]);
    expect(tracker.avatarSpecs()).toEqual([]);
  });

  it('秘书状态读回 same / 增量标记不是完整状态，不能把待办与运行数清零', () => {
    const tracker = new DeskWidgetTracker();
    tracker.ingestSecretaryListJson(
      JSON.stringify([{ id: 'default', projectId: 'p1', name: '小圆', avatar: null, order: 0 }])
    );
    tracker.ingestSecretaryStateJson(
      JSON.stringify({
        __ensoCached: {
          h: 'h1',
          v: {
            secretaryId: 'default',
            enabled: true,
            projectId: 'p1',
            profile: { name: '小圆', avatar: { color: '#c2553f' } },
            board: { needsYou: [{ kind: 'proposal' }], running: [{ kind: 'session' }] },
          },
        },
      }),
      'default'
    );

    const same = JSON.stringify({ __ensoCached: { h: 'h1', same: 1 } });
    const delta = JSON.stringify({
      __ensoCached: { h: 'h2', b: 'h1', ops: [{ op: 'replace', path: ['persona'], value: 'x' }] },
    });
    expect(tracker.ingestSecretaryStateJson(same, 'default')).toBe(false);
    expect(tracker.ingestSecretaryStateJson(delta, 'default')).toBe(false);

    expect(build(tracker).secretaries).toEqual([
      expect.objectContaining({ id: 'default', avatarColor: '#c2553f', needsYou: 1, running: 1 }),
    ]);
  });

  it('活跃会话属于秘书隐藏项目时，项目名显示对应秘书名字而不是 Secretary', () => {
    const tracker = new DeskWidgetTracker();
    tracker.ingestSettingsJson(
      JSON.stringify({
        'enso-settings': {
          state: {
            secretaryEnabled: true,
            projects: [
              { id: 'proj-sec-1', name: 'Secretary', path: '/tmp/secretary', kind: 'secretary' },
              { id: 'proj-sec-5', name: 'Secretary', path: '/tmp/sec-5', kind: 'secretary' },
              { id: 'proj-code', name: 'enso-code', path: '/work/enso-code' },
            ],
          },
        },
      })
    );
    tracker.ingestSecretaryListJson(
      JSON.stringify([
        { id: 'default', projectId: 'proj-sec-1', name: '爱酱', avatar: null, order: 0 },
        { id: 's-2', projectId: 'proj-sec-2', name: 'Ken', avatar: null, order: 1 },
        { id: 's-3', projectId: 'proj-sec-3', name: 'Enso小秘', avatar: null, order: 2 },
        { id: 's-4', projectId: 'proj-sec-4', name: '四号', avatar: null, order: 3 },
        { id: 's-5', projectId: 'proj-sec-5', name: '五号秘书', avatar: null, order: 4 },
      ])
    );
    tracker.ingestConversationsJson(
      JSON.stringify({
        seq: 1,
        value: {
          state: {
            conversations: {
              'c-sec-1': {
                id: 'c-sec-1',
                projectId: 'proj-sec-1',
                projectName: 'Secretary',
                title: '回前台直连恢复优化',
                status: 'running',
                updatedAt: 900,
              },
              'c-sec-5': {
                id: 'c-sec-5',
                projectId: 'proj-sec-5',
                title: '第五秘书任务',
                status: 'idle',
                updatedAt: 800,
              },
              'c-code': {
                id: 'c-code',
                projectId: 'proj-code',
                title: '人工审核弹窗原因',
                status: 'idle',
                updatedAt: 700,
              },
            },
          },
        },
      })
    );

    const snap = build(tracker);
    expect(snap.activeProject).toBe('爱酱');
    expect(snap.sessions.map((s) => [s.id, s.projectName])).toEqual([
      ['c-sec-1', '爱酱'],
      ['c-sec-5', '五号秘书'],
      ['c-code', 'enso-code'],
    ]);
  });

  it('秘书派出、接管或自身会话附带对应秘书头像信息，普通会话不附带', () => {
    const tracker = new DeskWidgetTracker();
    tracker.ingestSettingsJson(
      JSON.stringify({
        'enso-settings': {
          state: {
            secretaryEnabled: true,
            projects: [
              { id: 'proj-sec-1', name: 'Secretary', path: '/tmp/s1', kind: 'secretary' },
              { id: 'proj-code', name: 'enso-code', path: '/work/enso-code' },
            ],
          },
        },
      })
    );
    tracker.ingestSecretaryListJson(
      JSON.stringify([
        {
          id: 'default',
          projectId: 'proj-sec-1',
          name: '爱酱',
          avatar: { color: '#7c5cff', imageVersion: 2, imageHash: 'aaaa' },
          order: 0,
        },
        { id: 's-2', projectId: 'proj-sec-2', name: 'Ken', avatar: { color: '#2f9e75' }, order: 1 },
        { id: 's-3', projectId: 'proj-sec-3', name: '三号', avatar: null, order: 2 },
        { id: 's-4', projectId: 'proj-sec-4', name: '四号', avatar: null, order: 3 },
        {
          id: 's-5',
          projectId: 'proj-sec-5',
          name: '五号',
          avatar: { color: '#c2553f', imageVersion: 4, imageHash: 'eeee' },
          order: 4,
        },
      ])
    );
    tracker.ingestSecretaryStateJson(
      JSON.stringify({
        secretaryId: 's-2',
        enabled: true,
        projectId: 'proj-sec-2',
        profile: { name: 'Ken', avatar: { color: '#2f9e75', imageVersion: 1, imageHash: 'bbbb' } },
        board: { running: [], needsYou: [], done: [] },
        takeovers: [{ conversationId: 'c-takeover' }],
      }),
      's-2'
    );
    tracker.ingestConversationsJson(
      JSON.stringify({
        seq: 1,
        value: {
          state: {
            conversations: {
              'c-dispatched': {
                id: 'c-dispatched',
                projectId: 'proj-code',
                title: '五号派出的任务',
                secretaryOrigin: { secretaryConversationId: 'sec-5-chat', secretaryId: 's-5' },
                status: 'running',
                updatedAt: 400,
              },
              'c-takeover': {
                id: 'c-takeover',
                projectId: 'proj-code',
                title: 'Ken 接管的任务',
                status: 'running',
                updatedAt: 300,
              },
              'c-own': {
                id: 'c-own',
                projectId: 'proj-sec-1',
                title: '爱酱自己的对话',
                status: 'idle',
                updatedAt: 200,
              },
              'c-plain': {
                id: 'c-plain',
                projectId: 'proj-code',
                title: '普通手动会话',
                status: 'idle',
                updatedAt: 100,
              },
            },
          },
        },
      })
    );

    const snap = build(tracker);
    const byId = new Map(snap.sessions.map((s) => [s.id, s]));
    expect(byId.get('c-dispatched')).toMatchObject({
      projectName: 'enso-code',
      secretaryName: '五号',
      secretaryAvatarColor: '#c2553f',
      secretaryAvatarFile: 'sec-s-5-v4-eeee.img',
    });
    expect(byId.get('c-dispatched')?.secretaryTakenOver).toBeUndefined();

    expect(byId.get('c-takeover')).toMatchObject({
      projectName: 'enso-code',
      secretaryName: 'Ken',
      secretaryAvatarColor: '#2f9e75',
      secretaryAvatarFile: 'sec-s-2-v1-bbbb.img',
      secretaryTakenOver: true,
    });

    expect(byId.get('c-own')).toMatchObject({
      projectName: '爱酱',
      secretaryName: '爱酱',
      secretaryAvatarColor: '#7c5cff',
      secretaryAvatarFile: 'sec-default-v2-aaaa.img',
    });

    expect(byId.get('c-plain')?.secretaryName).toBeUndefined();
    expect(byId.get('c-plain')?.secretaryAvatarFile).toBeUndefined();

    // 第 5 个秘书虽不在前 4 个快捷入口里，但因托管了活跃会话，其头像也必须同步给原生
    expect(tracker.avatarSpecs().map((s) => s.fileName)).toContain('sec-s-5-v4-eeee.img');
  });

  it('只同步快照里真正引用的头像：与原生 pruneAvatars 保留集合一致', () => {
    const tracker = new DeskWidgetTracker();
    tracker.ingestSettingsJson(
      JSON.stringify({ 'enso-settings': { state: { secretaryEnabled: true, projects: [] } } })
    );
    tracker.ingestSecretaryListJson(
      JSON.stringify([
        { id: 'default', projectId: 'p-1', name: '一号', avatar: null, order: 0 },
        { id: 's-2', projectId: 'p-2', name: '二号', avatar: null, order: 1 },
        { id: 's-3', projectId: 'p-3', name: '三号', avatar: null, order: 2 },
        { id: 's-4', projectId: 'p-4', name: '四号', avatar: null, order: 3 },
        {
          id: 's-5',
          projectId: 'p-5',
          name: '五号',
          avatar: { color: '#c2553f', imageVersion: 4, imageHash: 'eeee' },
          order: 4,
        },
      ])
    );
    const ingest = (seq: number, dispatchedUpdatedAt: number) => {
      const conversations: Record<string, object> = {
        'c-s5': {
          id: 'c-s5',
          projectId: 'proj-code',
          title: '五号派出的旧任务',
          secretaryOrigin: { secretaryConversationId: 'sec-5-chat', secretaryId: 's-5' },
          status: 'idle',
          updatedAt: dispatchedUpdatedAt,
        },
      };
      for (let i = 1; i <= 6; i += 1) {
        conversations[`c-${i}`] = {
          id: `c-${i}`,
          projectId: 'proj-code',
          title: `普通会话 ${i}`,
          status: 'idle',
          updatedAt: i * 10,
        };
      }
      tracker.ingestConversationsJson(JSON.stringify({ seq, value: { state: { conversations } } }));
    };
    const nativeKeepSet = () => {
      const snap = build(tracker);
      return new Set(
        [
          ...(snap.secretaries ?? []).map((s) => s.avatarFile),
          ...snap.sessions.map((s) => s.secretaryAvatarFile),
        ].filter((f): f is string => typeof f === 'string')
      );
    };

    // 五号派出的会话排在前 6 个之外：快照不引用它的头像，原生会把它清掉，这里就不能同步
    ingest(1, 1);
    expect(nativeKeepSet().has('sec-s-5-v4-eeee.img')).toBe(false);
    expect(tracker.avatarSpecs().map((s) => s.fileName)).not.toContain('sec-s-5-v4-eeee.img');

    // 会话回到前 6 个：快照引用了头像，必须同步
    ingest(2, 100);
    expect(nativeKeepSet().has('sec-s-5-v4-eeee.img')).toBe(true);
    expect(tracker.avatarSpecs().map((s) => s.fileName)).toContain('sec-s-5-v4-eeee.img');
  });
});

describe('takeWidgetAvatarsToPush', () => {
  const spec = (fileName: string) => ({
    secretaryId: 's',
    fileName,
    localImageUrl: `x/${fileName}`,
  });

  it('头像不再被引用后忘掉已同步记录，再次被引用时重新推送（原生已把它清掉）', () => {
    const synced = new Set<string>();
    const inFlight = new Set<string>();

    expect(
      takeWidgetAvatarsToPush([spec('a.img')], synced, inFlight).map((s) => s.fileName)
    ).toEqual(['a.img']);
    synced.add('a.img');
    expect(takeWidgetAvatarsToPush([spec('a.img')], synced, inFlight)).toEqual([]);

    expect(takeWidgetAvatarsToPush([], synced, inFlight)).toEqual([]);
    expect(
      takeWidgetAvatarsToPush([spec('a.img')], synced, inFlight).map((s) => s.fileName)
    ).toEqual(['a.img']);
  });

  it('正在拉取的头像不重复推送', () => {
    const inFlight = new Set(['b.img']);
    expect(takeWidgetAvatarsToPush([spec('b.img')], new Set(), inFlight)).toEqual([]);
  });
});
