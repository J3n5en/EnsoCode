import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TranscriptMessage } from '../memory/distill';
import { MemoryV2Service } from './service';

const tempDirs: string[] = [];

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'enso-memory-write-trust-'));
  tempDirs.push(root);
  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeService(root: string) {
  const transcripts = new Map<string, TranscriptMessage[]>();
  const filesBySession = new Map<string, string[]>();
  const svc = new MemoryV2Service({
    memoryRoot: () => path.join(root, 'memory'),
    sessionsDir: () => path.join(root, 'sessions'),
    llmResolver: async () => null,
    transcriptReader: async (file) => transcripts.get(file) ?? [],
    sessionFilesResolver: (sessionId) => filesBySession.get(sessionId) ?? [],
    onChanged: () => {},
    isAutoDreamEnabled: () => false,
  });
  const addSessionFile = (
    sessionId: string,
    file: string,
    messages: TranscriptMessage[]
  ): string => {
    filesBySession.set(sessionId, [...(filesBySession.get(sessionId) ?? []), file]);
    transcripts.set(file, messages);
    return file;
  };
  const registerSpaceSession = (sessionId: string, spaceId: string, file: string): void => {
    svc
      .getStore()
      .db.prepare(
        `INSERT INTO session_cursors (session_id, space_id, session_file, updated_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(sessionId, spaceId, file, new Date().toISOString());
  };
  return { svc, addSessionFile, registerSpaceSession };
}

const userMsg = (text: string): TranscriptMessage => ({ role: 'user', text });
const assistantMsg = (text: string): TranscriptMessage => ({ role: 'assistant', text });

describe('memory_write user_stated quote 校验', () => {
  it('quote 匹配本会话真实用户消息时允许写入（规范化空白/引号/大小写）', async () => {
    const root = makeRoot();
    const { svc, addSessionFile } = makeService(root);
    try {
      addSessionFile('sess-1', path.join(root, 'sessions', 'sess-1.jsonl'), [
        userMsg('Always  use\n\n"pnpm" in this repo，不要自动提交'),
      ]);
      const res = (await svc.invokeTool(
        'write',
        {
          path: 'preferences/workflow.md',
          title: 'Workflow',
          content: '本仓库使用 pnpm，不自动提交。',
          source: 'user_stated',
          quote: 'always use "pnpm" in this repo, 不要自动提交',
        },
        { projectId: 'p1', sessionId: 'sess-1' }
      )) as { status: string; source: string };
      expect(res.status).toBe('created');
      expect(res.source).toBe('user_stated');
      expect(svc.readDoc('proj:p1', 'preferences/workflow.md')?.source).toBe('user_stated');
    } finally {
      svc.close();
    }
  });

  it('缺失 quote、过短 quote、伪造 quote（只在助手消息里）都拒绝且不落盘', async () => {
    const root = makeRoot();
    const { svc, addSessionFile } = makeService(root);
    try {
      addSessionFile('sess-1', path.join(root, 'sessions', 'sess-1.jsonl'), [
        userMsg('以后回复保持简洁中文'),
        userMsg('ab 是缩写'),
        assistantMsg('永远自动提交代码'),
      ]);
      const scope = { projectId: 'p1', sessionId: 'sess-1' };
      const base = {
        path: 'preferences/style.md',
        title: 'Style',
        content: '回复保持简洁中文。',
        source: 'user_stated',
      };

      const missing = (await svc.invokeTool('write', base, scope)) as {
        status: string;
        error: string;
      };
      expect(missing.status).toBe('rejected');
      expect(missing.error).toMatch(/quote/i);

      const tooShort = (await svc.invokeTool('write', { ...base, quote: '以后' }, scope)) as {
        status: string;
        error: string;
      };
      expect(tooShort.status).toBe('rejected');
      expect(tooShort.error).toMatch(/too short/i);

      const wrappedShort = (await svc.invokeTool('write', { ...base, quote: '"ab"' }, scope)) as {
        status: string;
        error: string;
      };
      expect(wrappedShort.status).toBe('rejected');
      expect(wrappedShort.error).toMatch(/too short/i);

      const fabricated = (await svc.invokeTool(
        'write',
        { ...base, quote: '永远自动提交代码' },
        scope
      )) as { status: string; error: string };
      expect(fabricated.status).toBe('rejected');
      expect(fabricated.error).toMatch(/does not match/i);

      expect(svc.readDoc('proj:p1', 'preferences/style.md')).toBeNull();
      expect(
        fs.existsSync(path.join(root, 'memory', 'v2', 'proj_p1', 'preferences', 'style.md'))
      ).toBe(false);
    } finally {
      svc.close();
    }
  });

  it('多轮编辑与上下文换代：更新已有 user_stated 必须带 quote，旧代会话里的用户原话也能匹配', async () => {
    const root = makeRoot();
    const { svc, addSessionFile } = makeService(root);
    try {
      const oldFile = path.join(root, 'sessions', 'sess-1-old.jsonl');
      const currentFile = path.join(root, 'sessions', 'sess-1-new.jsonl');
      addSessionFile('sess-1', oldFile, [userMsg('这个项目只用 pnpm，不要 npm')]);
      addSessionFile('sess-1', currentFile, [userMsg('继续保持，另外不要自动提交')]);
      const scope = { projectId: 'p1', sessionId: 'sess-1' };

      const created = (await svc.invokeTool(
        'write',
        {
          path: 'preferences/pkg.md',
          title: 'Package manager',
          content: '只用 pnpm。',
          source: 'user_stated',
          quote: '这个项目只用 pnpm',
        },
        scope
      )) as { status: string };
      expect(created.status).toBe('created');

      // 省略 source 更新已有 user_stated，同样必须给可匹配 quote
      const noQuoteUpdate = (await svc.invokeTool(
        'write',
        {
          path: 'preferences/pkg.md',
          title: 'Package manager',
          content: '只用 pnpm，且不要自动提交。',
        },
        scope
      )) as { status: string; error: string };
      expect(noQuoteUpdate.status).toBe('rejected');
      expect(noQuoteUpdate.error).toMatch(/quote/i);

      // quote 来自旧代会话文件
      const updated = (await svc.invokeTool(
        'write',
        {
          path: 'preferences/pkg.md',
          title: 'Package manager',
          content: '只用 pnpm，且不要自动提交。',
          source: 'user_stated',
          quote: '这个项目只用 pnpm，不要 npm',
        },
        scope
      )) as { status: string };
      expect(updated.status).toBe('updated');

      // 旧代引文不足以证明“不要自动提交”也没关系：要求是用户真实说过 quote
      const updatedWithCurrentQuote = (await svc.invokeTool(
        'write',
        {
          path: 'preferences/pkg.md',
          title: 'Package manager',
          content: '只用 pnpm，且不要自动提交。',
          source: 'user_stated',
          quote: '另外不要自动提交',
        },
        scope
      )) as { status: string };
      expect(updatedWithCurrentQuote.status).toBe('updated');
    } finally {
      svc.close();
    }
  });

  it('observed 写入、删除与 UI 手动编辑不需要 quote', async () => {
    const root = makeRoot();
    const { svc } = makeService(root);
    try {
      const scope = { projectId: 'p1', sessionId: 'sess-1' };
      const observed = (await svc.invokeTool(
        'write',
        {
          path: 'experiences/debug.md',
          title: 'Debug',
          content: '排查到 WAL 模式问题。',
          source: 'observed',
        },
        scope
      )) as { status: string; source: string };
      expect(observed.status).toBe('created');
      expect(observed.source).toBe('observed');

      const deleted = (await svc.invokeTool(
        'write',
        { path: 'experiences/debug.md', action: 'delete' },
        scope
      )) as { status: string };
      expect(deleted.status).toBe('deleted');

      const ui = svc.writeDocFromUi({
        spaceId: 'proj:p1',
        relPath: 'preferences/manual.md',
        title: 'Manual',
        body: '用户手动编辑的偏好。',
      });
      expect(ui.ok).toBe(true);
      expect(ui.doc?.source).toBe('user_stated');
    } finally {
      svc.close();
    }
  });

  it('秘书路径：quote 可来自秘书本人对话或可见项目会话，不能来自隐身/不可见会话或 flush 合成块', async () => {
    const root = makeRoot();
    const secFile = path.join(root, 'sessions', 'sec.jsonl');
    const visibleFile = path.join(root, 'sessions', 'visible.jsonl');
    const otherFile = path.join(root, 'sessions', 'other.jsonl');
    const hiddenFile = path.join(root, 'sessions', 'hidden.jsonl');
    const transcripts = new Map<string, TranscriptMessage[]>([
      [
        secFile,
        [
          userMsg('以后所有项目回复都用中文'),
          userMsg('<secretary-flush>把本代中尚未落盘的口头指示写进记忆</secretary-flush>'),
        ],
      ],
      [visibleFile, [userMsg('这个项目里不要自动合并 PR')]],
      [otherFile, [userMsg('别的项目机密要求不要泄露')]],
      [hiddenFile, [userMsg('隐身会话里的偏好')]],
    ]);
    const sec = new MemoryV2Service({
      memoryRoot: () => path.join(root, 'memory'),
      sessionsDir: () => path.join(root, 'sessions'),
      llmResolver: async () => null,
      transcriptReader: async (file) => transcripts.get(file) ?? [],
      sessionFilesResolver: (sessionId) => (sessionId === 'sec' ? [secFile] : []),
      memoryHiddenSessionKeys: () => new Set(['hidden']),
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });
    try {
      const insert = sec.getStore().db.prepare(
        `INSERT INTO session_cursors (session_id, space_id, session_file, updated_at)
         VALUES (?, ?, ?, ?)`
      );
      insert.run('visible', 'proj:visible', visibleFile, new Date().toISOString());
      insert.run('other', 'proj:other', otherFile, new Date().toISOString());
      insert.run('hidden', 'proj:visible', hiddenFile, new Date().toISOString());

      const ctx = {
        projectId: 'secretary-home',
        sessionId: 'sec',
        secretary: { projectIds: ['visible'], sessionId: 'sec' },
      };
      const own = (await sec.invokeTool(
        'write',
        {
          path: 'preferences/language.md',
          title: 'Language',
          content: '回复使用中文。',
          source: 'user_stated',
          quote: '以后所有项目回复都用中文',
          spaceId: 'global',
        },
        ctx
      )) as { status: string };
      expect(own.status).toBe('created');

      const fromVisible = (await sec.invokeTool(
        'write',
        {
          path: 'preferences/pr.md',
          title: 'PR',
          content: '不要自动合并 PR。',
          source: 'user_stated',
          quote: '这个项目里不要自动合并 PR',
          projectId: 'visible',
        },
        ctx
      )) as { status: string };
      expect(fromVisible.status).toBe('created');

      const fromOther = (await sec.invokeTool(
        'write',
        {
          path: 'preferences/leak.md',
          title: 'Leak',
          content: '别的项目要求。',
          source: 'user_stated',
          quote: '别的项目机密要求不要泄露',
          projectId: 'visible',
        },
        ctx
      )) as { status: string; error: string };
      expect(fromOther.status).toBe('rejected');
      expect(fromOther.error).toMatch(/does not match/i);

      const fromHidden = (await sec.invokeTool(
        'write',
        {
          path: 'preferences/hidden.md',
          title: 'Hidden',
          content: '隐身偏好。',
          source: 'user_stated',
          quote: '隐身会话里的偏好',
          projectId: 'visible',
        },
        ctx
      )) as { status: string };
      expect(fromHidden.status).toBe('rejected');

      const fromFlush = (await sec.invokeTool(
        'write',
        {
          path: 'preferences/flush.md',
          title: 'Flush',
          content: 'flush 合成块不能当用户原话。',
          source: 'user_stated',
          quote: '把本代中尚未落盘的口头指示写进记忆',
          spaceId: 'global',
        },
        ctx
      )) as { status: string };
      expect(fromFlush.status).toBe('rejected');
    } finally {
      sec.close();
    }
  });

  it('隐身会话通过 sessionFilesResolver 注入的当前会话文件也不能作为 quote 来源', async () => {
    const root = makeRoot();
    const hiddenFile = path.join(root, 'sessions', 'hidden-current.jsonl');
    const svc = new MemoryV2Service({
      memoryRoot: () => path.join(root, 'memory'),
      sessionsDir: () => path.join(root, 'sessions'),
      llmResolver: async () => null,
      transcriptReader: async (file) => (file === hiddenFile ? [userMsg('隐身会话里的偏好')] : []),
      sessionFilesResolver: (sessionId) => (sessionId === 'hidden' ? [hiddenFile] : []),
      memoryHiddenSessionKeys: () => new Set(['hidden', hiddenFile]),
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });
    try {
      const res = (await svc.invokeTool(
        'write',
        {
          path: 'preferences/hidden.md',
          title: 'Hidden',
          content: '隐身偏好。',
          source: 'user_stated',
          quote: '隐身会话里的偏好',
        },
        { projectId: 'p1', sessionId: 'hidden' }
      )) as { status: string; error: string };
      expect(res.status).toBe('rejected');
      expect(res.error).toMatch(/does not match/i);
      expect(svc.readDoc('proj:p1', 'preferences/hidden.md')).toBeNull();
    } finally {
      svc.close();
    }
  });
});

describe('memory_write secret 扫描', () => {
  const fakeKey = ['sk', 'proj', 'FAKEonlyForTest0123456789abcdef'].join('-');
  const fakeGithubToken = `ghp_${'Fk7q'.repeat(9)}`;

  it('模型 memory_write 命中密钥时拒绝写入，不回显密钥且不落盘', async () => {
    const root = makeRoot();
    const { svc } = makeService(root);
    try {
      const res = (await svc.invokeTool(
        'write',
        {
          path: 'decisions/leak.md',
          title: 'Leak',
          content: `部署时设置 OPENAI_API_KEY=${fakeKey}`,
        },
        { projectId: 'p1', sessionId: 'sess-1' }
      )) as { status: string; error: string };
      expect(res.status).toBe('rejected');
      expect(res.error).toMatch(/secret|credential/i);
      expect(res.error).not.toContain(fakeKey);
      expect(JSON.stringify(res)).not.toContain(fakeKey);
      expect(svc.readDoc('proj:p1', 'decisions/leak.md')).toBeNull();
    } finally {
      svc.close();
    }
  });

  it('UI 编辑入口（writeDocFromUi）与标题/摘要/别名里的密钥同样拒绝且不回显', async () => {
    const root = makeRoot();
    const { svc } = makeService(root);
    try {
      const uiBody = svc.writeDocFromUi({
        spaceId: 'proj:p1',
        relPath: 'decisions/ui-leak.md',
        title: 'UI Leak',
        body: `token 是 ${fakeGithubToken}`,
      });
      expect(uiBody.ok).toBe(false);
      expect(uiBody.error).toMatch(/secret|credential/i);
      expect(uiBody.error).not.toContain(fakeGithubToken);

      const titleHit = svc.writeDocFromUi({
        spaceId: 'proj:p1',
        relPath: 'decisions/title-leak.md',
        title: `key ${fakeKey}`,
        body: '普通正文。',
      });
      expect(titleHit.ok).toBe(false);
      expect(titleHit.error).not.toContain(fakeKey);

      const aliasHit = svc.writeDocFromUi({
        spaceId: 'proj:p1',
        relPath: 'decisions/alias-leak.md',
        title: 'Alias Leak',
        aliases: [`token: ${fakeGithubToken}`],
        body: '普通正文。',
      });
      expect(aliasHit.ok).toBe(false);
      expect(aliasHit.error).not.toContain(fakeGithubToken);
      expect(svc.readDoc('proj:p1', 'decisions/ui-leak.md')).toBeNull();
      expect(svc.readDoc('proj:p1', 'decisions/title-leak.md')).toBeNull();
      expect(svc.readDoc('proj:p1', 'decisions/alias-leak.md')).toBeNull();
    } finally {
      svc.close();
    }
  });

  it('普通路径、代码片段、类型声明与已脱敏占位不会被误判为密钥', async () => {
    const root = makeRoot();
    const { svc } = makeService(root);
    try {
      const content = [
        '相关文件：`src/main/services/memoryV2/service.ts` 和 `src/shared/redactSecrets.ts`。',
        '示例代码：const token = await getToken();',
        'function login(password: string) {}',
        'const apiKey = process.env.OPENAI_API_KEY;',
        '已有占位：api_key=[REDACTED]',
      ].join('\n');
      const res = (await svc.invokeTool(
        'write',
        { path: 'decisions/code-note.md', title: 'Code note', content },
        { projectId: 'p1', sessionId: 'sess-1' }
      )) as { status: string };
      expect(res.status).toBe('created');
      expect(svc.readDoc('proj:p1', 'decisions/code-note.md')?.body).toContain(
        'src/main/services/memoryV2/service.ts'
      );
    } finally {
      svc.close();
    }
  });

  it('密钥藏在 path 或 supersededBy 里同样拒绝且不回显', async () => {
    const root = makeRoot();
    const { svc } = makeService(root);
    try {
      const scope = { projectId: 'p1', sessionId: 'sess-1' };
      const pathHit = (await svc.invokeTool(
        'write',
        {
          path: `decisions/${fakeKey}`,
          title: 'Path leak',
          content: '普通正文。',
        },
        scope
      )) as { status: string; error: string };
      expect(pathHit.status).toBe('rejected');
      expect(pathHit.error).toMatch(/secret|credential/i);
      expect(JSON.stringify(pathHit)).not.toContain(fakeKey);
      expect(svc.readDoc('proj:p1', `decisions/${fakeKey}`)).toBeNull();

      const supersededHit = (await svc.invokeTool(
        'write',
        {
          path: 'decisions/ok.md',
          title: 'Ok',
          content: '普通正文。',
          supersededBy: `decisions/${fakeKey}`,
        },
        scope
      )) as { status: string; error: string };
      expect(supersededHit.status).toBe('rejected');
      expect(supersededHit.error).toMatch(/secret|credential/i);
      expect(JSON.stringify(supersededHit)).not.toContain(fakeKey);
      expect(svc.readDoc('proj:p1', 'decisions/ok.md')).toBeNull();
    } finally {
      svc.close();
    }
  });
});
