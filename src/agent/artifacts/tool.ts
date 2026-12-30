import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import {
  type ArtifactToolDetails,
  artifactDisplayTitle,
  describeSelectionLocator,
  normalizeArtifactRelPath,
  parseUrlArtifactJson,
  resolveUrlArtifactPath,
} from '@shared/artifacts';
import {
  deleteArtifact,
  listArtifactSnapshots,
  listArtifactVersions,
  listCommentThreads,
  markCommentThreadChanged,
  readArtifact,
  replyCommentThread,
  restoreArtifactVersion,
  writeArtifact,
} from './store';

const ARTIFACT_ACTIONS = [
  'create',
  'update',
  'patch',
  'url',
  'delete',
  'list',
  'read',
  'list_versions',
  'restore_version',
  'read_comments',
  'reply_comment',
  'mark_comment_changed',
] as const;

const ArtifactToolParams = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: [...ARTIFACT_ACTIONS],
      description: 'Artifact operation to perform.',
    },
    path: {
      type: 'string',
      description:
        'Relative path inside the session artifact directory (e.g. "report.md", "dashboard.html", "pr-1188.url.json").',
    },
    content: {
      type: 'string',
      description: 'Full UTF-8 content for create or update.',
    },
    edits: {
      type: 'array',
      description: 'Incremental search/replace edits for action="patch".',
      items: {
        type: 'object',
        properties: {
          oldText: { type: 'string', description: 'Exact text to find in the artifact.' },
          newText: { type: 'string', description: 'Replacement text.' },
        },
        required: ['oldText', 'newText'],
      },
    },
    title: { type: 'string', description: 'Optional human-readable display title.' },
    summary: {
      type: 'string',
      description: 'Short 1-2 sentence summary shown on the artifact card.',
    },
    userFacing: {
      type: 'boolean',
      description:
        'Whether to show a prominent artifact card in chat (default true; set false for background bookmarks or scratch files).',
    },
    requestFeedback: {
      type: 'boolean',
      description:
        'Set true when the user should review and click Proceed/Approve before you continue execution.',
    },
    url: { type: 'string', description: 'Target http(s) URL for action="url".' },
    description: { type: 'string', description: 'Optional description for action="url".' },
    version: {
      type: 'integer',
      minimum: 1,
      description: 'Target version number for action="read" or "restore_version".',
    },
    threadId: {
      type: 'string',
      description: 'Comment thread id for action="reply_comment" or "mark_comment_changed".',
    },
    text: {
      type: 'string',
      description: 'Reply message or change note for comment actions.',
    },
    includeResolved: {
      type: 'boolean',
      description: 'Include resolved comment threads in action="read_comments" (default false).',
    },
  },
  required: ['action'],
} as unknown as ToolDefinition['parameters'];

export interface CreateArtifactToolOptions {
  agentDataDir: string;
  conversationId: string;
}

function ok(text: string, details: ArtifactToolDetails) {
  return { content: [{ type: 'text' as const, text }], details };
}

export function createArtifactTool(options: CreateArtifactToolOptions): ToolDefinition {
  const { agentDataDir, conversationId } = options;
  return {
    name: 'artifact',
    label: 'Artifact',
    description:
      'Create, incrementally patch, version, bookmark, and review persistent session artifacts ' +
      '(Markdown reports, interactive HTML widgets/dashboards, URL bookmarks, code/data files) ' +
      'in the session artifact directory. Supports version history/restore and bidirectional comment threads.',
    promptSnippet:
      'Use `artifact` for rich interactive HTML dashboards/widgets, extensive Markdown reports, actionable URL bookmarks, or deliverables that evolve across versions and accept user review comments.',
    parameters: ArtifactToolParams,
    execute: async (_toolCallId, rawParams) => {
      const params = (rawParams ?? {}) as {
        action: ArtifactToolDetails['action'];
        path?: string;
        content?: string;
        edits?: Array<{ oldText: string; newText: string }>;
        title?: string;
        summary?: string;
        userFacing?: boolean;
        requestFeedback?: boolean;
        url?: string;
        description?: string;
        version?: number;
        threadId?: string;
        text?: string;
        includeResolved?: boolean;
      };

      switch (params.action) {
        case 'list': {
          const snapshots = listArtifactSnapshots(agentDataDir, conversationId);
          if (snapshots.length === 0) {
            return ok('No artifacts in this session yet.', {
              kind: 'artifact',
              action: 'list',
              snapshots,
            });
          }
          const lines = snapshots.map(
            (s) =>
              `- ${s.relPath} (${s.kind}, v${s.metadata.version}${s.readOnly ? ', read-only' : ''}${s.commentCount > 0 ? `, ${s.commentCount} open comments` : ''}): ${artifactDisplayTitle(s)}`
          );
          return ok(lines.join('\n'), { kind: 'artifact', action: 'list', snapshots });
        }

        case 'read': {
          if (!params.path) throw new Error('artifact read requires path');
          const res = readArtifact(agentDataDir, conversationId, params.path, params.version);
          if (!res.ok) throw new Error(res.error);
          const header = `Artifact ${res.snapshot.relPath} (v${res.version}, ${res.snapshot.kind})`;
          const body =
            res.encoding === 'utf8'
              ? res.content
              : `[Binary ${res.snapshot.kind} artifact, ${res.snapshot.size} bytes at ${res.snapshot.absolutePath}]`;
          return ok(`${header}\n\n${body}`, {
            kind: 'artifact',
            action: 'read',
            snapshot: res.snapshot,
          });
        }

        case 'create':
        case 'update': {
          if (!params.path) throw new Error(`artifact ${params.action} requires path`);
          if (typeof params.content !== 'string') {
            throw new Error(`artifact ${params.action} requires content`);
          }
          const snapshot = writeArtifact({
            agentDataDir,
            conversationId,
            relPath: params.path,
            content: params.content,
            title: params.title,
            summary: params.summary,
            userFacing: params.userFacing,
            requestFeedback: params.requestFeedback,
            source: 'agent',
          });
          const lines = [
            `Saved artifact ${snapshot.relPath} (v${snapshot.metadata.version})`,
            `Path: ${snapshot.absolutePath}`,
          ];
          if (snapshot.kind === 'html') {
            lines.push(
              `Inline embed hint: <artifact-embed path="${snapshot.relPath}"></artifact-embed>`
            );
          }
          if (snapshot.metadata.requestFeedback) {
            lines.push(
              'RequestFeedback is active: pause here and wait for the user to review and click Proceed or send feedback before continuing.'
            );
          }
          return ok(lines.join('\n'), {
            kind: 'artifact',
            action: params.action,
            snapshot,
          });
        }

        case 'patch': {
          if (!params.path) throw new Error('artifact patch requires path');
          if (!Array.isArray(params.edits) || params.edits.length === 0) {
            throw new Error('artifact patch requires a non-empty edits array');
          }
          const loaded = readArtifact(agentDataDir, conversationId, params.path);
          if (!loaded.ok) throw new Error(loaded.error);
          if (loaded.encoding !== 'utf8') {
            throw new Error('artifact patch only supports UTF-8 text artifacts');
          }
          if (loaded.snapshot.readOnly) {
            throw new Error(
              `Artifact "${params.path}" is read-only (inherited from parent session); create a new artifact in this session instead.`
            );
          }
          let next = loaded.content;
          for (let i = 0; i < params.edits.length; i += 1) {
            const edit = params.edits[i];
            const idx = next.indexOf(edit.oldText);
            if (idx < 0) {
              throw new Error(
                `artifact patch edit #${i + 1} failed: oldText not found in ${params.path}`
              );
            }
            next = next.slice(0, idx) + edit.newText + next.slice(idx + edit.oldText.length);
          }
          const snapshot = writeArtifact({
            agentDataDir,
            conversationId,
            relPath: params.path,
            content: next,
            title: params.title,
            summary: params.summary,
            userFacing: params.userFacing,
            requestFeedback: params.requestFeedback,
            source: 'agent',
            versionNote: `Patched (${params.edits.length} edit${params.edits.length > 1 ? 's' : ''})`,
          });
          const lines = [
            `Patched artifact ${snapshot.relPath} → v${snapshot.metadata.version} (${params.edits.length} edit${params.edits.length > 1 ? 's' : ''})`,
          ];
          if (snapshot.metadata.requestFeedback) {
            lines.push(
              'RequestFeedback is active: pause here and wait for the user to review and click Proceed or send feedback before continuing.'
            );
          }
          return ok(lines.join('\n'), { kind: 'artifact', action: 'patch', snapshot });
        }

        case 'url': {
          if (!params.url || !params.title) {
            throw new Error('artifact url requires url and title');
          }
          const payloadJson = JSON.stringify(
            {
              url: params.url.trim(),
              title: params.title.trim(),
              ...(params.description?.trim() ? { description: params.description.trim() } : {}),
            },
            null,
            2
          );
          if (!parseUrlArtifactJson(payloadJson)) {
            throw new Error('artifact url requires a valid http(s) URL and non-empty title');
          }
          const target = resolveUrlArtifactPath(params.title, params.path);
          const snapshot = writeArtifact({
            agentDataDir,
            conversationId,
            relPath: target,
            content: payloadJson,
            title: params.title.trim(),
            summary: params.summary ?? params.description ?? params.url.trim(),
            userFacing: params.userFacing ?? true,
            requestFeedback: false,
            source: 'agent',
          });
          return ok(`Saved URL artifact ${snapshot.relPath}: ${params.url}`, {
            kind: 'artifact',
            action: 'url',
            snapshot,
          });
        }

        case 'delete': {
          if (!params.path) throw new Error('artifact delete requires path');
          const removed = deleteArtifact(agentDataDir, conversationId, params.path);
          return ok(
            removed ? `Deleted artifact ${params.path}` : `Artifact not found: ${params.path}`,
            {
              kind: 'artifact',
              action: 'delete',
            }
          );
        }

        case 'list_versions': {
          if (!params.path) throw new Error('artifact list_versions requires path');
          const versions = listArtifactVersions(agentDataDir, conversationId, params.path);
          const text =
            versions.length === 0
              ? `No versions recorded for ${params.path}`
              : versions
                  .map(
                    (v) =>
                      `- v${v.version} (${v.source}, ${v.size} B${v.note ? `, ${v.note}` : ''})`
                  )
                  .join('\n');
          return ok(text, { kind: 'artifact', action: 'list_versions' });
        }

        case 'restore_version': {
          if (!params.path || !params.version) {
            throw new Error('artifact restore_version requires path and version');
          }
          const snapshot = restoreArtifactVersion(
            agentDataDir,
            conversationId,
            params.path,
            params.version
          );
          if (!snapshot) {
            throw new Error(`Version v${params.version} not found for ${params.path}`);
          }
          return ok(
            `Restored ${snapshot.relPath} from v${params.version} as v${snapshot.metadata.version}`,
            { kind: 'artifact', action: 'restore_version', snapshot }
          );
        }

        case 'read_comments': {
          const threads = listCommentThreads(
            agentDataDir,
            conversationId,
            params.path,
            params.includeResolved === true
          );
          if (threads.length === 0) {
            return ok('No matching comment threads.', {
              kind: 'artifact',
              action: 'read_comments',
            });
          }
          const lines = threads.map((t) => {
            const { locator, quote } = describeSelectionLocator(t.selection);
            const replies = t.replies.map((r) => `  - [${r.author}] ${r.body}`).join('\n');
            return `[${t.id}] ${t.relPath} (${t.status}, ${locator}${quote ? `, quote="${quote.slice(0, 120)}"` : ''})\n${replies}`;
          });
          return ok(lines.join('\n\n'), { kind: 'artifact', action: 'read_comments' });
        }

        case 'reply_comment': {
          if (!params.path || !params.threadId || !params.text) {
            throw new Error('artifact reply_comment requires path, threadId, and text');
          }
          const rel = normalizeArtifactRelPath(params.path);
          if (!rel) throw new Error(`Invalid artifact path: ${params.path}`);
          const thread = replyCommentThread({
            agentDataDir,
            conversationId,
            relPath: rel,
            threadId: params.threadId,
            author: 'agent',
            body: params.text,
          });
          if (!thread) throw new Error(`Comment thread not found: ${params.threadId}`);
          return ok(`Replied to comment thread ${thread.id} on ${rel}.`, {
            kind: 'artifact',
            action: 'reply_comment',
            threadId: thread.id,
          });
        }

        case 'mark_comment_changed': {
          if (!params.path || !params.threadId) {
            throw new Error('artifact mark_comment_changed requires path and threadId');
          }
          const rel = normalizeArtifactRelPath(params.path);
          if (!rel) throw new Error(`Invalid artifact path: ${params.path}`);
          const thread = markCommentThreadChanged({
            agentDataDir,
            conversationId,
            relPath: rel,
            threadId: params.threadId,
            note: params.text,
          });
          if (!thread) {
            throw new Error(`Open comment thread not found: ${params.threadId}`);
          }
          return ok(
            `Marked thread ${thread.id} on ${rel} as changed (v${thread.afterVersion}); waiting for user verification.`,
            { kind: 'artifact', action: 'mark_comment_changed', threadId: thread.id }
          );
        }
      }
    },
  };
}
