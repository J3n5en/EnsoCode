import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCommentThread, updateArtifactReviewState } from './store';
import { createArtifactTool } from './tool';

describe('createArtifactTool 端到端执行与边界校验', () => {
  let tmpDir: string;
  const convId = 'conv-tool-e2e';

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'enso-artifact-tool-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function execTool(params: Record<string, unknown>) {
    const tool = createArtifactTool({ agentDataDir: tmpDir, conversationId: convId });
    const res = await tool.execute(
      'call-1',
      params as never,
      undefined as never,
      undefined as never,
      undefined as never
    );
    const text = res.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    return { res, text, details: res.details as Record<string, unknown> | undefined };
  }

  it('覆盖 create → patch → list_versions → restore_version → 双向评论闭环 → url → delete', async () => {
    // 1. create
    const created = await execTool({
      action: 'create',
      path: 'reports/design.md',
      content: '# Design v1\n\nInitial body.\n',
      title: 'Design Doc',
      summary: 'Architecture overview',
      requestFeedback: true,
    });
    expect(created.text).toContain('v1');
    expect(created.text).toContain('reports/design.md');

    // 2. patch
    const patched = await execTool({
      action: 'patch',
      path: 'reports/design.md',
      edits: [{ oldText: 'Initial body.', newText: 'Updated body with details.' }],
      note: 'Add details',
    });
    expect(patched.text).toContain('v2');

    // 3. list_versions
    const versions = await execTool({ action: 'list_versions', path: 'reports/design.md' });
    expect(versions.text).toContain('v1');
    expect(versions.text).toContain('v2');

    // 4. 用户评论并提交，Agent 读评论、回复、改稿并标 changed
    const thread = createCommentThread({
      agentDataDir: tmpDir,
      conversationId: convId,
      relPath: 'reports/design.md',
      body: 'Please clarify section 2',
      selection: { kind: 'full_file' },
    });
    expect(thread).not.toBeNull();
    if (!thread) return;
    updateArtifactReviewState({
      agentDataDir: tmpDir,
      conversationId: convId,
      relPath: 'reports/design.md',
      approvalStatus: 'changes_requested',
      submitDraftThreads: true,
    });

    const comments = await execTool({ action: 'read_comments', path: 'reports/design.md' });
    expect(comments.text).toContain(thread.id);
    expect(comments.text).toContain('Please clarify section 2');

    const replied = await execTool({
      action: 'reply_comment',
      path: 'reports/design.md',
      threadId: thread.id,
      text: 'Clarified in v3!',
    });
    expect(replied.text).toContain(thread.id);

    const v3 = await execTool({
      action: 'update',
      path: 'reports/design.md',
      content: '# Design v3\n\nClarified section 2.\n',
    });
    expect(v3.text).toContain('v3');

    const changed = await execTool({
      action: 'mark_comment_changed',
      path: 'reports/design.md',
      threadId: thread.id,
      afterVersion: 3,
    });
    expect(changed.text).toContain('changed');

    // 5. restore_version（无损生成 v4）
    const restored = await execTool({
      action: 'restore_version',
      path: 'reports/design.md',
      version: 1,
    });
    expect(restored.text).toContain('v4');

    const readV4 = await execTool({ action: 'read', path: 'reports/design.md' });
    expect(readV4.text).toContain('Initial body.');

    // 6. url bookmark
    const bookmark = await execTool({
      action: 'url',
      path: 'links/docs.url.json',
      url: 'https://example.com/guide',
      title: 'Guide',
    });
    expect(bookmark.text).toContain('links/docs.url.json');

    const listed = await execTool({ action: 'list' });
    expect(listed.text).toContain('reports/design.md');
    expect(listed.text).toContain('links/docs.url.json');

    // 7. delete
    const del = await execTool({ action: 'delete', path: 'links/docs.url.json' });
    expect(del.text).toContain('Deleted');
  });

  it('拒绝越界路径、空 url、不存在的 oldText 等边界输入', async () => {
    await expect(
      execTool({ action: 'create', path: '../escape.md', content: 'bad' })
    ).rejects.toThrow();

    await expect(
      execTool({ action: 'url', path: 'bad.url', url: 'javascript:alert(1)' })
    ).rejects.toThrow();

    await execTool({ action: 'create', path: 'a.md', content: 'hello world' });
    await expect(
      execTool({
        action: 'patch',
        path: 'a.md',
        edits: [{ oldText: 'NOT_PRESENT', newText: 'x' }],
      })
    ).rejects.toThrow();
  });
});
