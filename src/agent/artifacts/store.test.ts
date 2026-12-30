import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createCommentThread,
  deleteArtifact,
  deleteCommentThread,
  forkArtifactDir,
  listArtifactSnapshots,
  listArtifactVersions,
  listCommentThreads,
  markCommentThreadChanged,
  readArtifact,
  replyCommentThread,
  resolveArtifactFilePath,
  restoreArtifactVersion,
  setCommentThreadResolved,
  updateArtifactReviewState,
  writeArtifact,
} from './store';
import { createArtifactTool } from './tool';

describe('agent/artifacts/store & tool', () => {
  let root = '';

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'enso-artifacts-store-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('支持不可变版本、回滚、Compare 读取与双向评论线程闭环', () => {
    const v1 = writeArtifact({
      agentDataDir: root,
      conversationId: 'conv-1',
      relPath: 'report.md',
      content: '# v1\nhello',
      title: '性能报告',
      summary: '初版分析',
      requestFeedback: true,
    });
    expect(v1.metadata).toMatchObject({
      title: '性能报告',
      version: 1,
      requestFeedback: true,
      reviewState: 'pending_review',
      approvalStatus: 'pending',
    });

    const thread = createCommentThread({
      agentDataDir: root,
      conversationId: 'conv-1',
      relPath: 'report.md',
      body: '补充 P99 指标',
      selection: { kind: 'text', startLine: 2, endLine: 2, quote: 'hello' },
    });
    expect(thread?.status).toBe('draft');

    const reviewed = updateArtifactReviewState({
      agentDataDir: root,
      conversationId: 'conv-1',
      relPath: 'report.md',
      approvalStatus: 'changes_requested',
      submitDraftThreads: true,
    });
    expect(reviewed.submittedThreads).toHaveLength(1);
    expect(reviewed.submittedThreads[0]?.status).toBe('waiting');
    expect(reviewed.submittedThreads[0]?.beforeVersion).toBe(1);

    const v2 = writeArtifact({
      agentDataDir: root,
      conversationId: 'conv-1',
      relPath: 'report.md',
      content: '# v2\nwith P99',
      requestFeedback: false,
    });
    expect(v2.metadata.version).toBe(2);
    expect(v2.metadata.reviewState).toBe('modified');
    expect(listArtifactVersions(root, 'conv-1', 'report.md').map((v) => v.version)).toEqual([1, 2]);
    expect(readArtifact(root, 'conv-1', 'report.md', 1)).toMatchObject({
      ok: true,
      version: 1,
      content: '# v1\nhello',
    });

    const changed = markCommentThreadChanged({
      agentDataDir: root,
      conversationId: 'conv-1',
      relPath: 'report.md',
      threadId: thread!.id,
      note: '已补 P99',
    });
    expect(changed?.status).toBe('changed');
    expect(changed?.afterVersion).toBe(2);
    expect(changed?.replies).toHaveLength(2);

    const resolved = setCommentThreadResolved({
      agentDataDir: root,
      conversationId: 'conv-1',
      relPath: 'report.md',
      threadId: thread!.id,
      resolved: true,
    });
    expect(resolved?.status).toBe('resolved');

    const restored = restoreArtifactVersion(root, 'conv-1', 'report.md', 1);
    expect(restored?.metadata.version).toBe(3);
    expect(readArtifact(root, 'conv-1', 'report.md')).toMatchObject({
      ok: true,
      version: 3,
      content: '# v1\nhello',
    });

    expect(deleteCommentThread(root, 'conv-1', 'report.md', thread!.id)).toBe(true);
    expect(deleteArtifact(root, 'conv-1', 'report.md')).toBe(true);
    expect(listArtifactSnapshots(root, 'conv-1')).toEqual([]);
  });

  it('HTML 改版自动重定位源码偏移锚点，删除元素后标 missing', () => {
    const html1 = '<body>\n  <button id="a">Save</button>\n</body>';
    writeArtifact({
      agentDataDir: root,
      conversationId: 'conv-html',
      relPath: 'ui.html',
      content: html1,
    });
    const offset = html1.indexOf('<button');
    const thread = createCommentThread({
      agentDataDir: root,
      conversationId: 'conv-html',
      relPath: 'ui.html',
      body: '换主色',
      selection: {
        kind: 'html_element',
        sourceOffset: offset,
        sourceLine: 2,
        selector: '#a',
        tagName: 'button',
        quote: 'Save',
      },
    });
    writeArtifact({
      agentDataDir: root,
      conversationId: 'conv-html',
      relPath: 'ui.html',
      content: '<body>\n  <header>Title</header>\n  <button id="a">Save</button>\n</body>',
    });
    const moved = listCommentThreads(root, 'conv-html', 'ui.html')[0];
    expect(moved?.id).toBe(thread?.id);
    expect(moved?.selection.kind === 'html_element' && moved.selection.sourceLine).toBe(3);

    writeArtifact({
      agentDataDir: root,
      conversationId: 'conv-html',
      relPath: 'ui.html',
      content: '<body><p>no buttons</p></body>',
    });
    const gone = listCommentThreads(root, 'conv-html', 'ui.html')[0];
    expect(gone?.selection.kind === 'html_element' && gone.selection.missing).toBe(true);
  });

  it('artifact 工具覆盖 create / patch / url / read_comments / reply / mark_comment_changed / restore', async () => {
    const tool = createArtifactTool({ agentDataDir: root, conversationId: 'conv-tool' });
    const created = await tool.execute(
      'c1',
      {
        action: 'create',
        path: 'dash.html',
        content: '<h1>v1</h1>',
        title: '指标页',
        summary: '核心指标',
        requestFeedback: true,
      } as never,
      undefined,
      undefined,
      {} as never
    );
    expect((created.content[0] as { text: string }).text).toContain('RequestFeedback is active');

    await tool.execute(
      'c2',
      {
        action: 'patch',
        path: 'dash.html',
        edits: [{ oldText: '<h1>v1</h1>', newText: '<h1>v2</h1>' }],
      } as never,
      undefined,
      undefined,
      {} as never
    );
    expect(readArtifact(root, 'conv-tool', 'dash.html')).toMatchObject({
      ok: true,
      version: 2,
      content: '<h1>v2</h1>',
    });

    await tool.execute(
      'c3',
      {
        action: 'url',
        url: 'https://github.com/J3n5en/EnsoCode/pull/1188',
        title: 'PR #1188',
      } as never,
      undefined,
      undefined,
      {} as never
    );
    const list = listArtifactSnapshots(root, 'conv-tool');
    expect(list.some((s) => s.kind === 'url')).toBe(true);

    const thr = createCommentThread({
      agentDataDir: root,
      conversationId: 'conv-tool',
      relPath: 'dash.html',
      body: '字号放大',
      selection: { kind: 'full_file' },
    });
    await tool.execute(
      'c4',
      {
        action: 'reply_comment',
        path: 'dash.html',
        threadId: thr!.id,
        text: '好的马上改',
      } as never,
      undefined,
      undefined,
      {} as never
    );
    await tool.execute(
      'c5',
      {
        action: 'mark_comment_changed',
        path: 'dash.html',
        threadId: thr!.id,
        text: '已调大到 24px',
      } as never,
      undefined,
      undefined,
      {} as never
    );
    const updatedThread = listCommentThreads(root, 'conv-tool', 'dash.html')[0];
    expect(updatedThread?.status).toBe('changed');
    expect(updatedThread?.replies.map((r) => r.author)).toEqual(['user', 'agent', 'agent']);

    // 拒绝符号链接越界 + scratch 默认不展示 + fork 容量策略
    writeArtifact({
      agentDataDir: root,
      conversationId: 'conv-tool',
      relPath: 'scratch/tmp.py',
      content: 'print(1)',
      userFacing: false,
    });
    expect(
      listArtifactSnapshots(root, 'conv-tool').some((s) => s.relPath === 'scratch/tmp.py')
    ).toBe(false);
    const outside = path.join(root, 'secret.txt');
    writeFileSync(outside, 'secret', 'utf8');
    const dir = resolveArtifactFilePath(root, 'conv-tool', 'dash.html')!.dir;
    symlinkSync(outside, path.join(dir, 'link.md'));
    expect(resolveArtifactFilePath(root, 'conv-tool', 'link.md')).toBeNull();

    expect(forkArtifactDir(root, 'conv-tool', 'fork-copy', { maxCopyBytes: 100_000 }).mode).toBe(
      'copied'
    );
    expect(forkArtifactDir(root, 'conv-tool', 'fork-ref', { maxCopyBytes: 4 }).mode).toBe(
      'referenced'
    );
    expect(listArtifactSnapshots(root, 'fork-ref').every((s) => s.readOnly === true)).toBe(true);
    expect(
      replyCommentThread({
        agentDataDir: root,
        conversationId: 'conv-tool',
        relPath: 'dash.html',
        threadId: thr!.id,
        author: 'user',
        body: '再微调一下',
      })?.status
    ).toBe('draft');
  });
});
