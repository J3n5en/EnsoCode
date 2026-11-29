// 每 300ms 看一次会话列表，按标题给会话挂徽标、写元数据；标题约定见 verify-session-badges.mjs
const PLAN = {
  'Badge Alpha': [
    { id: 'inbox', badge: { count: 3, tone: 'accent' } },
    { id: 'column', badge: { text: 'Review', tone: 'warning', tooltip: '看板：Review 列' } },
    { id: 'pr', badge: { text: 'PR #12', tone: 'success' } },
  ],
  'Badge Beta': [
    { id: 'inbox', badge: { count: 120, tone: 'danger' } },
    { id: 'column', badge: { text: 'Doing', tone: 'neutral' } },
  ],
};

export async function activate(enso) {
  const done = new Set();
  const tick = async () => {
    const { sessions } = await enso.session.list({ scope: 'all' });
    for (const session of sessions) {
      const plan = PLAN[session.title];
      if (!plan || done.has(session.id)) continue;
      await enso.session.setBadges(plan.map((u) => ({ sessionId: session.id, ...u })));
      await enso.session.setMetadata(session.id, {
        title: session.title,
        column: plan[1].badge.text,
      });
      done.add(session.id);
    }
  };
  setInterval(() => void tick().catch(() => undefined), 300);
}
