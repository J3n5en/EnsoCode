import { describe, expect, it, vi } from 'vitest';

vi.mock('./secretaries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./secretaries')>()),
  secretaryContext: (id: string) =>
    id === 'known' ? { id: 'known', dir: '/nonexistent/secretary', projectId: 'p-sec' } : null,
}));

const { invokeSecretaryOp, secretaryHandlersFor } = await import('./tools');

describe('invokeSecretaryOp', () => {
  it('秘书不存在或没带秘书 id 时拒绝：op 只在某个秘书的上下文里执行', async () => {
    expect(
      await invokeSecretaryOp('project_list', {}, { secretaryConversationId: 'sec-1' })
    ).toEqual({ ok: false, error: 'secretary not found' });
    expect(
      await invokeSecretaryOp(
        'project_list',
        {},
        { secretaryConversationId: 'sec-1', secretaryId: 'gone' }
      )
    ).toEqual({ ok: false, error: 'secretary not found' });
  });

  it('参数不是对象时拒绝', async () => {
    expect(
      await invokeSecretaryOp('project_list', [], {
        secretaryConversationId: 'sec-1',
        secretaryId: 'known',
      })
    ).toEqual({ ok: false, error: 'invalid arguments: arguments must be a JSON object' });
  });

  it('降权回合拦截定时写入、发文件与档案/技能/工具提案', async () => {
    const handlers = secretaryHandlersFor(
      { id: 'known', dir: '/nonexistent/secretary', projectId: 'p-sec' },
      () => null
    );
    const ctx = { secretaryConversationId: 'sec-1', secretaryId: 'known' };
    for (const op of [
      'schedule_add',
      'schedule_remove',
      'contact_send_file',
      'secretary_profile_propose',
      'skill_propose',
      'tool_propose',
      'project_open',
      'project_create',
      'project_clone',
    ] as const) {
      expect(await handlers[op]({}, ctx), op).toEqual({
        ok: false,
        error: 'forbidden in downgraded colleague turn',
      });
    }
  });
});
