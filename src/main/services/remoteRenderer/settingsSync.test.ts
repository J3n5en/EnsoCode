import { describe, expect, it } from 'vitest';
import { REMOTE_SECRET_SENTINEL } from './secrets';
import { createSettingsSync } from './settingsSync';

type Store = { version?: number; state: Record<string, unknown> };

const store = (state: Record<string, unknown>, version = 18): Store => ({ version, state });

describe('settingsSync', () => {
  it('桌面新增 provider 后，手机基于旧 baseRev 改其他字段时三路合并保留桌面 provider 且不损坏密钥', () => {
    const sync = createSettingsSync(1_000_000);
    const desktop = { id: 1 };
    const phone = { id: 2 };

    const p1 = { id: 'p1', name: 'OpenAI', apiKey: 'sk-old', models: [{ id: 'gpt-4o' }] };
    const s1 = store({ theme: 'light', providers: [p1] });
    const phoneRev = sync.noteSettingsRead(phone, s1);

    // 桌面新增 p2 并轮换 p1 的 apiKey
    const p1Rotated = { ...p1, apiKey: 'sk-rotated' };
    const p2 = { id: 'p2', name: 'Anthropic', apiKey: 'sk-ant', models: [{ id: 'claude' }] };
    const s2 = store({ theme: 'light', providers: [p1Rotated, p2] });
    sync.syncCurrentSettings(s2);

    // 手机还没收到 SETTINGS_CHANGED，基于旧状态改了 theme（p1 密钥为脱敏哨兵，不含 p2）
    const phoneIncoming = store({
      theme: 'dark',
      providers: [{ ...p1, apiKey: REMOTE_SECRET_SENTINEL }],
    });
    const plan = sync.mergeSettingsWrite(phone, s2, phoneIncoming, phoneRev, { remote: true });

    expect(plan.rejected).toBe(false);
    expect(plan.mergedConcurrent).toBe(true);
    expect(plan.value).toEqual(store({ theme: 'dark', providers: [p1Rotated, p2] }));
  });

  it('桌面与手机并发修改 providers：桌面新增与手机编辑/新增同时保留', () => {
    const sync = createSettingsSync(2_000_000);
    const phone = { id: 2 };

    const p1 = { id: 'p1', name: 'OpenAI', apiKey: 'sk-1', models: [{ id: 'm1' }] };
    const s1 = store({ providers: [p1] });
    const phoneRev = sync.noteSettingsRead(phone, s1);

    // 桌面修改 p1 的 apiKey 并新增 pDesktop
    const pDesktop = { id: 'p-desktop', name: 'DeepSeek', apiKey: 'sk-ds' };
    const s2 = store({ providers: [{ ...p1, apiKey: 'sk-2' }, pDesktop] });
    sync.syncCurrentSettings(s2);

    // 手机并发把 p1 改名并新增 pPhone
    const pPhone = { id: 'p-phone', name: 'Qwen', apiKey: 'sk-qwen' };
    const phoneIncoming = store({
      providers: [{ ...p1, name: 'My OpenAI', apiKey: REMOTE_SECRET_SENTINEL }, pPhone],
    });
    const plan = sync.mergeSettingsWrite(phone, s2, phoneIncoming, phoneRev, { remote: true });

    expect(plan.rejected).toBe(false);
    expect(plan.mergedConcurrent).toBe(true);
    expect(plan.value).toEqual(
      store({
        providers: [{ ...p1, name: 'My OpenAI', apiKey: 'sk-2' }, pDesktop, pPhone],
      })
    );
  });

  it('同端连续写回（含改完再改回）无需重读也能正确追踪基线，且后续并发仍只合入增量', () => {
    const sync = createSettingsSync(3_000_000);
    const phone = { id: 2 };

    const s1 = store({ theme: 'light', fontSize: 14, providers: [{ id: 'p1', apiKey: 'sk-1' }] });
    const phoneRev = sync.noteSettingsRead(phone, s1);

    // 手机第 1 写：theme -> dark
    const w1 = store({
      theme: 'dark',
      fontSize: 14,
      providers: [{ id: 'p1', apiKey: REMOTE_SECRET_SENTINEL }],
    });
    const plan1 = sync.mergeSettingsWrite(phone, s1, w1, phoneRev, { remote: true });
    expect(plan1.rejected).toBe(false);
    expect(plan1.mergedConcurrent).toBe(false);
    plan1.commit(plan1.value);

    // 手机第 2 写（未重读，仍带 phoneRev）：theme 改回 light
    const w2 = store({
      theme: 'light',
      fontSize: 14,
      providers: [{ id: 'p1', apiKey: REMOTE_SECRET_SENTINEL }],
    });
    const plan2 = sync.mergeSettingsWrite(phone, plan1.value, w2, phoneRev, { remote: true });
    expect(plan2.rejected).toBe(false);
    expect(plan2.mergedConcurrent).toBe(false);
    expect(plan2.value).toEqual(s1);
    plan2.commit(plan2.value);

    // 桌面新增 p2
    const sDesktop = store({
      theme: 'light',
      fontSize: 14,
      providers: [
        { id: 'p1', apiKey: 'sk-1' },
        { id: 'p2', apiKey: 'sk-2' },
      ],
    });
    sync.syncCurrentSettings(sDesktop);

    // 手机在收到 SETTINGS_CHANGED 前连续写 fontSize=16，再写 fontSize=18
    const w3 = store({
      theme: 'light',
      fontSize: 16,
      providers: [{ id: 'p1', apiKey: REMOTE_SECRET_SENTINEL }],
    });
    const plan3 = sync.mergeSettingsWrite(phone, sDesktop, w3, phoneRev, { remote: true });
    expect(plan3.mergedConcurrent).toBe(true);
    expect(plan3.value).toEqual(store({ ...sDesktop.state, fontSize: 16 }));
    plan3.commit(plan3.value);

    const w4 = store({
      theme: 'light',
      fontSize: 18,
      providers: [{ id: 'p1', apiKey: REMOTE_SECRET_SENTINEL }],
    });
    const plan4 = sync.mergeSettingsWrite(phone, plan3.value, w4, phoneRev, { remote: true });
    expect(plan4.mergedConcurrent).toBe(true);
    expect(plan4.value).toEqual(store({ ...sDesktop.state, fontSize: 18 }));
  });

  it('重读在途时收到基于上一个 readRev 的写回仍按旧基线三路合并，不会误判删除新 provider', () => {
    const sync = createSettingsSync(4_000_000);
    const phone = { id: 2 };

    const s1 = store({ theme: 'light', providers: [{ id: 'p1', apiKey: 'sk-1' }] });
    const rev1 = sync.noteSettingsRead(phone, s1);

    const s2 = store({
      theme: 'light',
      providers: [
        { id: 'p1', apiKey: 'sk-1' },
        { id: 'p2', apiKey: 'sk-2' },
      ],
    });
    sync.syncCurrentSettings(s2);

    // 手机已发出 SETTINGS_READ（宿主已记下 rev2），但回复尚未完成 rehydrate
    const rev2 = sync.noteSettingsRead(phone, s2);
    expect(rev2).toBeGreaterThan(rev1);

    // 在此窗口手机内存仍是 s1，发来了基于 rev1 的写回
    const staleWrite = store({
      theme: 'dark',
      providers: [{ id: 'p1', apiKey: REMOTE_SECRET_SENTINEL }],
    });
    const plan = sync.mergeSettingsWrite(phone, s2, staleWrite, rev1, { remote: true });
    expect(plan.rejected).toBe(false);
    expect(plan.mergedConcurrent).toBe(true);
    expect(plan.value).toEqual(store({ ...s2.state, theme: 'dark' }));
  });

  it('拒收 baseRev=0（乐观缓存）、旧启动周期 baseRev 以及未读过宿主的远端冷写', () => {
    const sync = createSettingsSync(5_000_000);
    const phone = { id: 9 };
    const current = store({ providers: [{ id: 'p1', apiKey: 'sk-1' }] });
    sync.syncCurrentSettings(current);

    expect(
      sync.mergeSettingsWrite(phone, current, store({ providers: [] }), 0, { remote: true })
        .rejected
    ).toBe(true);
    expect(
      sync.mergeSettingsWrite(phone, current, store({ providers: [] }), 4_999_999, {
        remote: true,
      }).rejected
    ).toBe(true);
    expect(
      sync.mergeSettingsWrite(phone, current, store({ providers: [] }), undefined, {
        remote: true,
      }).rejected
    ).toBe(true);
  });

  it('远端断链重建后新 senderId 带着本周期旧 baseRev 写回仍能命中全局快照完成三路合并', () => {
    const sync = createSettingsSync(6_000_000);
    const oldPhone = { id: 10 };
    const newPhone = { id: 11 };

    const s1 = store({ theme: 'light', providers: [{ id: 'p1', apiKey: 'sk-1' }] });
    const rev1 = sync.noteSettingsRead(oldPhone, s1);

    const s2 = store({
      theme: 'light',
      providers: [
        { id: 'p1', apiKey: 'sk-1' },
        { id: 'p2', apiKey: 'sk-2' },
      ],
    });
    sync.syncCurrentSettings(s2);

    const plan = sync.mergeSettingsWrite(
      newPhone,
      s2,
      store({ theme: 'dark', providers: [{ id: 'p1', apiKey: REMOTE_SECRET_SENTINEL }] }),
      rev1,
      { remote: true }
    );
    expect(plan.rejected).toBe(false);
    expect(plan.mergedConcurrent).toBe(true);
    expect(plan.value).toEqual(store({ ...s2.state, theme: 'dark' }));
  });

  it('桌面删除字段时，手机对该字段的并发修改不复活桌面已删的字段、也不把脱敏密钥写成空串', () => {
    const sync = createSettingsSync(7_000_000);
    const phone = { id: 12 };

    const s1 = store({
      mcpServers: [{ id: 'm1', command: 'node', env: { SECRET: 'sk-secret' } }],
    });
    const phoneRev = sync.noteSettingsRead(phone, s1);

    // 桌面删掉 m1 的 env
    const s2 = store({ mcpServers: [{ id: 'm1', command: 'node' }] });
    sync.syncCurrentSettings(s2);

    // 手机并发编辑 env 的另一个键，仍带着原密钥哨兵
    const phoneIncoming = store({
      mcpServers: [
        {
          id: 'm1',
          command: 'node',
          env: { SECRET: REMOTE_SECRET_SENTINEL, ADDED: 'x' },
        },
      ],
    });
    const plan = sync.mergeSettingsWrite(phone, s2, phoneIncoming, phoneRev, { remote: true });
    expect(plan.rejected).toBe(false);
    expect(plan.value).toEqual(s2);
  });

  it('桌面删除整个 state 字段时，手机对该字段的并发修改被桌面删除覆盖', () => {
    const sync = createSettingsSync(8_000_000);
    const phone = { id: 13 };

    const s1 = store({
      theme: 'light',
      providers: [{ id: 'p1', apiKey: 'sk-1' }],
    });
    const phoneRev = sync.noteSettingsRead(phone, s1);

    const s2 = store({ theme: 'light' });
    sync.syncCurrentSettings(s2);

    const phoneIncoming = store({
      theme: 'light',
      providers: [{ id: 'p1', name: 'renamed', apiKey: REMOTE_SECRET_SENTINEL }],
    });
    const plan = sync.mergeSettingsWrite(phone, s2, phoneIncoming, phoneRev, { remote: true });
    expect(plan.rejected).toBe(false);
    expect(plan.value).toEqual(s2);
  });
});
