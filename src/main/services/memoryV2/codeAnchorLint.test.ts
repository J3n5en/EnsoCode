import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { relocateCodeAnchor } from '@shared/memory/anchorRelocate';
import {
  type MemoryV2CodeAnchor,
  type MemoryV2Doc,
  normalizeCodeAnchorPath,
  normalizeCodeAnchors,
  parseMemoryMarkdown,
  serializeMemoryMarkdown,
} from '@shared/memory/v2';
import { afterEach, describe, expect, it } from 'vitest';
import { buildAgenticSystemPrompt } from './agenticDream';
import { formatCodeAnchorDriftForDream, lintCodeAnchors } from './codeAnchorLint';
import { MemoryV2Store } from './store';

const tmpDirs: string[] = [];

function makeTempDir(prefix = 'enso-code-anchor-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function sha256(content: string): string {
  return createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');
}

function makeDoc(overrides: Partial<MemoryV2Doc> = {}): MemoryV2Doc {
  const now = '2026-12-09T00:00:00.000Z';
  return {
    id: 'proj:test/decisions/auth.md',
    spaceId: 'proj:test',
    relPath: 'decisions/auth.md',
    category: 'decisions',
    title: 'Auth Policy',
    abstract: 'Auth policy decision',
    keywords: ['auth'],
    body: 'We verify JWT tokens before dispatching requests.',
    source: 'observed',
    createdAt: now,
    updatedAt: now,
    usageCount: 1,
    lastUsedAt: now,
    ...overrides,
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('v2 code_anchors frontmatter & normalization', () => {
  it('sanitizes paths, enforces max 5 anchors and 300-char excerpt cap', () => {
    expect(normalizeCodeAnchorPath('./src\\main\\index.ts')).toBe('src/main/index.ts');
    expect(normalizeCodeAnchorPath('../secret.ts')).toBeNull();
    expect(normalizeCodeAnchorPath('src/../../etc/passwd')).toBeNull();
    expect(normalizeCodeAnchorPath('/etc/passwd')).toBeNull();
    expect(normalizeCodeAnchorPath('C:\\Windows\\System32\\cmd.exe')).toBeNull();
    expect(normalizeCodeAnchorPath('~/private.key')).toBeNull();

    const longExcerpt = 'x'.repeat(420);
    const raw = [
      { path: '../escape.ts', hash: 'abc', lines: [1, 2], excerpt: 'bad' },
      { path: '/abs/path.ts', hash: 'abc', lines: [1, 2], excerpt: 'bad' },
      { path: 'src/empty.ts', hash: 'abc', lines: [1, 2], excerpt: '   ' },
      { path: './src\\a.ts', hash: 'h1', lines: [5, 3], excerpt: longExcerpt },
      { path: 'src/b.ts', hash: 'h2', lines: [1, 2], excerpt: 'line b' },
      { path: 'src/c.ts', hash: 'h3', lines: [1, 2], excerpt: 'line c' },
      { path: 'src/d.ts', hash: 'h4', lines: [1, 2], excerpt: 'line d' },
      { path: 'src/e.ts', hash: 'h5', lines: [1, 2], excerpt: 'line e' },
      { path: 'src/f.ts', hash: 'h6', lines: [1, 2], excerpt: 'line f (should be dropped)' },
    ];

    const normalized = normalizeCodeAnchors(raw);
    expect(normalized).toHaveLength(5);
    expect(normalized[0]).toEqual({
      path: 'src/a.ts',
      hash: 'h1',
      lines: [5, 5],
      excerpt: 'x'.repeat(300),
    });
    expect(normalized.map((a) => a.path)).toEqual([
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
      'src/d.ts',
      'src/e.ts',
    ]);
  });

  it('roundtrips code_anchors through serializeMemoryMarkdown and parseMemoryMarkdown', () => {
    const anchors: MemoryV2CodeAnchor[] = [
      {
        path: 'src/main/auth.ts',
        hash: sha256('const x = 1;'),
        lines: [10, 13],
        excerpt:
          'export function verifyToken(token: string) {\n  return token.startsWith("v2_");\n}',
      },
    ];
    const md = serializeMemoryMarkdown(
      {
        title: 'Token Verification',
        abstract: 'Uses v2_ prefix',
        keywords: ['auth', 'token'],
        source: 'observed',
        createdAt: '2026-12-09T00:00:00.000Z',
        updatedAt: '2026-12-09T00:00:00.000Z',
        codeAnchors: anchors,
      },
      'Body content stays untouched.'
    );

    expect(md).toContain('code_anchors: [');
    const parsed = parseMemoryMarkdown(md, 'decisions/token.md');
    expect(parsed.frontmatter.codeAnchors).toEqual(anchors);
    expect(parsed.body).toBe('Body content stays untouched.');
  });
});

describe('relocateCodeAnchor (0-token relocation engine)', () => {
  it('returns intact on matching file hash', () => {
    const content = 'const a = 1;\nconst b = 2;\n';
    const hash = sha256(content);
    const anchor: MemoryV2CodeAnchor = {
      path: 'src/a.ts',
      hash,
      lines: [1, 2],
      excerpt: 'const a = 1;\nconst b = 2;',
    };
    const res = relocateCodeAnchor(anchor, content, hash);
    expect(res).toEqual({
      anchor,
      status: 'intact',
      similarity: 1,
      currentLines: [1, 2],
    });
  });

  it('returns moved with updated lines when file shifts and chooses occurrence closest to original line', () => {
    const snippet = 'export function computeScore(x: number) {\n  return x * 2;\n}';
    const currentFile = [
      '// header 1',
      '// header 2',
      snippet,
      '// spacer 1',
      '// spacer 2',
      '// spacer 3',
      '// spacer 4',
      '// spacer 5',
      snippet,
    ]
      .join('\n')
      .replace(/\n/g, '\r\n');

    const anchor: MemoryV2CodeAnchor = {
      path: 'src/score.ts',
      hash: 'old-hash',
      lines: [10, 12],
      excerpt: `${snippet}   `,
    };
    const res = relocateCodeAnchor(anchor, currentFile, sha256(currentFile));
    expect(res.status).toBe('moved');
    expect(res.similarity).toBe(1);
    // Second occurrence starts at line 11 (closer to original line 10 than line 3)
    expect(res.currentLines).toEqual([11, 13]);
  });

  it('returns changed with similarity >= 0.6 and currentText on partial edit (seed-line match)', () => {
    const oldExcerpt = [
      'export function validateSessionToken(token: string, nowMs: number) {',
      '  if (!token || token.length < 16) return false;',
      '  return checkSignature(token, nowMs);',
      '}',
    ].join('\n');

    const currentFile = [
      'import { checkSignature } from "./crypto";',
      '',
      'export function validateSessionToken(token: string, nowMs: number) {',
      '  if (!token || token.length < 24) return false;',
      '  return checkSignature(token, nowMs) && !isRevoked(token);',
      '}',
    ].join('\n');

    const anchor: MemoryV2CodeAnchor = {
      path: 'src/session.ts',
      hash: 'old-hash',
      lines: [1, 4],
      excerpt: oldExcerpt,
    };
    const res = relocateCodeAnchor(anchor, currentFile, sha256(currentFile));
    expect(res.status).toBe('changed');
    expect(res.similarity).toBeGreaterThanOrEqual(0.6);
    expect(res.currentLines).toEqual([3, 6]);
    expect(res.currentText).toContain('token.length < 24');
  });

  it('falls back to line-level token overlap when seed lines do not match literally', () => {
    const oldExcerpt = ['const timeout = 5000;', 'const retries = 3;', 'const mode = "fast";'].join(
      '\n'
    );
    const currentFile = [
      '// config',
      'const timeout = 8000;',
      'const retries = 5;',
      'const mode = "fast";',
    ].join('\n');

    const anchor: MemoryV2CodeAnchor = {
      path: 'src/config.ts',
      hash: 'old-hash',
      lines: [1, 3],
      excerpt: oldExcerpt,
    };
    const res = relocateCodeAnchor(anchor, currentFile, sha256(currentFile));
    expect(res.status).toBe('changed');
    expect(res.similarity).toBeGreaterThanOrEqual(0.6);
    expect(res.currentLines?.[0]).toBe(2);
  });

  it('returns missing when file is null or snippet is completely rewritten (< 0.6 LCS)', () => {
    const anchor: MemoryV2CodeAnchor = {
      path: 'src/deleted.ts',
      hash: 'old-hash',
      lines: [1, 3],
      excerpt: 'export function legacyAuth(user: string) {\n  return md5(user);\n}',
    };

    expect(relocateCodeAnchor(anchor, null, null)).toEqual({
      anchor,
      status: 'missing',
      similarity: 0,
    });

    const rewritten = 'class PaymentLedger {\n  recordInvoice(amountCents: number) {}\n}\n';
    const res = relocateCodeAnchor(anchor, rewritten, sha256(rewritten));
    expect(res.status).toBe('missing');
    expect(res.similarity).toBeLessThan(0.6);
  });
});

describe('lintCodeAnchors & formatCodeAnchorDriftForDream', () => {
  it('blocks path traversal and symlinks escaping projectRoot', () => {
    const outerDir = makeTempDir('enso-outer-');
    const projectRoot = path.join(outerDir, 'repo');
    fs.mkdirSync(projectRoot, { recursive: true });

    const secretFile = path.join(outerDir, 'outside-secret.txt');
    const secretContent = 'SUPER_SECRET_TOKEN_VALUE_12345';
    fs.writeFileSync(secretFile, secretContent, 'utf8');

    const escapeLink = path.join(projectRoot, 'escape-link.txt');
    fs.symlinkSync(secretFile, escapeLink);

    const doc = makeDoc({
      codeAnchors: [
        {
          path: '../outside-secret.txt',
          hash: sha256(secretContent),
          lines: [1, 1],
          excerpt: secretContent,
        },
        {
          path: secretFile,
          hash: sha256(secretContent),
          lines: [1, 1],
          excerpt: secretContent,
        },
        {
          path: 'escape-link.txt',
          hash: sha256(secretContent),
          lines: [1, 1],
          excerpt: secretContent,
        },
      ],
    });

    const items = lintCodeAnchors([doc], projectRoot);
    // All three must be blocked from reading the outside file (never intact, never leak currentText)
    expect(items).toHaveLength(3);
    for (const item of items) {
      expect(item.status).toBe('missing');
      expect(item.similarity).toBe(0);
      expect(item.currentText).toBeUndefined();
    }
  });

  it('never reads secret files or leaks secrets from anchored code into the Dream prompt', () => {
    const projectRoot = makeTempDir('enso-proj-secret-');
    fs.mkdirSync(path.join(projectRoot, 'src'), { recursive: true });
    const envSecret = 'sk-livesecretvalue1234567890';
    fs.writeFileSync(
      path.join(projectRoot, '.env'),
      `NODE_ENV=production\nOPENAI_API_KEY=${envSecret}\n`,
      'utf8'
    );
    const codeSecret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    fs.writeFileSync(
      path.join(projectRoot, 'src/client.ts'),
      `export const client = createClient({\n  githubToken: '${codeSecret}',\n  retries: 3,\n});\n`,
      'utf8'
    );

    const doc = makeDoc({
      codeAnchors: [
        { path: '.env', hash: 'stale', lines: [2, 2], excerpt: 'OPENAI_API_KEY=sk-oldvalue' },
        {
          path: 'src/client.ts',
          hash: 'stale',
          lines: [1, 4],
          excerpt: "export const client = createClient({\n  githubToken: '',\n  retries: 2,\n});",
        },
      ],
    });

    const items = lintCodeAnchors([doc], projectRoot);
    const envItem = items.find((item) => item.anchor.path === '.env');
    expect(envItem?.currentText).toBeUndefined();
    const prompt = formatCodeAnchorDriftForDream(items);
    expect(prompt).toContain('src/client.ts');
    expect(prompt).not.toContain(envSecret);
    expect(prompt).not.toContain(codeSecret);
  });

  it('keeps intact, moved, and deprecated docs silent while reporting changed and missing clearly', () => {
    const projectRoot = makeTempDir('enso-proj-');
    fs.mkdirSync(path.join(projectRoot, 'src'), { recursive: true });

    const intactContent = 'export const MAX_RETRIES = 3;\n';
    fs.writeFileSync(path.join(projectRoot, 'src/intact.ts'), intactContent, 'utf8');

    const movedExcerpt = 'export function keepMe(x: number) {\n  return x + 1;\n}';
    const movedContent = `// inserted header\n// inserted line 2\n${movedExcerpt}\n`;
    fs.writeFileSync(path.join(projectRoot, 'src/moved.ts'), movedContent, 'utf8');

    const changedOld = [
      'export function parseConfig(raw: string) {',
      '  const data = JSON.parse(raw);',
      '  return data.timeout ?? 3000;',
      '}',
    ].join('\n');
    const changedNew = [
      'export function parseConfig(raw: string) {',
      '  const data = JSON.parse(raw);',
      '  return data.timeout ?? 10000;',
      '}',
    ].join('\n');
    fs.writeFileSync(path.join(projectRoot, 'src/changed.ts'), changedNew, 'utf8');

    const docs: MemoryV2Doc[] = [
      makeDoc({
        relPath: 'decisions/intact.md',
        codeAnchors: [
          {
            path: 'src/intact.ts',
            hash: sha256(intactContent),
            lines: [1, 1],
            excerpt: 'export const MAX_RETRIES = 3;',
          },
          {
            path: 'src/moved.ts',
            hash: 'stale-hash',
            lines: [1, 3],
            excerpt: movedExcerpt,
          },
        ],
      }),
      makeDoc({
        relPath: 'decisions/deprecated-note.md',
        status: 'deprecated',
        codeAnchors: [
          {
            path: 'src/nonexistent.ts',
            hash: 'dead',
            lines: [1, 2],
            excerpt: 'never reported because doc is deprecated',
          },
        ],
      }),
      makeDoc({
        relPath: 'decisions/drifted.md',
        codeAnchors: [
          {
            path: 'src/changed.ts',
            hash: 'old-hash',
            lines: [1, 4],
            excerpt: changedOld,
          },
          {
            path: 'src/deleted.ts',
            hash: 'old-hash',
            lines: [5, 8],
            excerpt: 'export const REMOVED_FLAG = true;',
          },
        ],
      }),
    ];

    const drift = lintCodeAnchors(docs, projectRoot);
    expect(drift).toHaveLength(2);
    expect(drift[0]).toMatchObject({
      relPath: 'decisions/drifted.md',
      status: 'changed',
      currentLines: [1, 4],
    });
    expect(drift[1]).toMatchObject({
      relPath: 'decisions/drifted.md',
      status: 'missing',
    });

    const formatted = formatCodeAnchorDriftForDream(drift);
    expect(formatted).toContain('CODE ANCHOR DRIFT (2):');
    expect(formatted).toContain('[CHANGED] decisions/drifted.md -> src/changed.ts:1-4');
    expect(formatted).toContain('before:');
    expect(formatted).toContain('current:');
    expect(formatted).toContain('10000');
    expect(formatted).toContain('[MISSING] decisions/drifted.md -> src/deleted.ts:5-8');
    expect(formatCodeAnchorDriftForDream([])).toBe('');
  });

  it('documents CODE ANCHOR DRIFT priority in buildAgenticSystemPrompt', () => {
    const prompt = buildAgenticSystemPrompt(true);
    expect(prompt).toContain('CODE ANCHOR DRIFT');
    expect(prompt).toContain('[CHANGED]');
    expect(prompt).toContain('[MISSING]');
  });

  it('redacts secrets in code anchor excerpts before persisting them', () => {
    const storeRoot = makeTempDir('enso-store-redact-');
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const store = new MemoryV2Store(storeRoot);
    try {
      const written = store.writeDoc({
        spaceId: 'proj:demo',
        relPath: 'decisions/github-client.md',
        title: 'GitHub client',
        abstract: 'GitHub client is created in src/client.ts',
        keywords: ['github', 'client'],
        body: 'The GitHub client is created in `src/client.ts`.',
        codeAnchors: [
          {
            path: 'src/client.ts',
            hash: 'h',
            lines: [1, 2],
            excerpt: `export const client = createClient({\n  githubToken: '${secret}',`,
          },
        ],
      });
      expect(written.status).toBe('written');
      if (written.status !== 'written') return;
      expect(written.doc.codeAnchors?.[0]?.excerpt).not.toContain(secret);
      expect(written.afterMarkdown).toContain('code_anchors:');
      expect(written.afterMarkdown).not.toContain(secret);
      expect(JSON.stringify(store.listDocs('proj:demo'))).not.toContain(secret);
    } finally {
      store.close();
    }
  });

  it('roundtrips codeAnchors through MemoryV2Store writeDoc -> listDocs -> lintCodeAnchors', () => {
    const storeRoot = makeTempDir('enso-store-');
    const projectRoot = makeTempDir('enso-proj-e2e-');
    fs.mkdirSync(path.join(projectRoot, 'src'), { recursive: true });

    const originalCode = [
      'export function resolveTimeoutMs(raw?: number) {',
      '  return raw && raw > 0 ? raw : 3000;',
      '}',
    ].join('\n');
    const targetFile = path.join(projectRoot, 'src/timeout.ts');
    fs.writeFileSync(targetFile, `${originalCode}\n`, 'utf8');

    const store = new MemoryV2Store(storeRoot);
    try {
      const anchor: MemoryV2CodeAnchor = {
        path: 'src/timeout.ts',
        hash: sha256(`${originalCode}\n`),
        lines: [1, 3],
        excerpt: originalCode,
      };
      const written = store.writeDoc({
        spaceId: 'proj:demo',
        relPath: 'decisions/timeout.md',
        title: 'Default Timeout',
        abstract: 'Default timeout is 3000ms',
        keywords: ['timeout', 'config'],
        body: 'Default timeout in `src/timeout.ts` is 3000ms.',
        codeAnchors: [anchor],
      });
      expect(written.status).toBe('written');
      if (written.status === 'written') {
        expect(written.doc.codeAnchors).toEqual([anchor]);
      }

      // Updating without codeAnchors preserves existing anchors
      const updated = store.writeDoc({
        spaceId: 'proj:demo',
        relPath: 'decisions/timeout.md',
        body: 'Default timeout in `src/timeout.ts` is 3000ms (verified).',
      });
      expect(updated.status).toBe('written');

      const docsBefore = store.listDocs('proj:demo');
      expect(docsBefore).toHaveLength(1);
      expect(docsBefore[0].codeAnchors).toEqual([anchor]);
      expect(store.readDoc('proj:demo', 'decisions/timeout.md')?.codeAnchors).toEqual([anchor]);
      expect(lintCodeAnchors(docsBefore, projectRoot)).toEqual([]);

      // Modify the anchored file and verify end-to-end drift detection via store.listDocs
      const mutatedCode = [
        'export function resolveTimeoutMs(raw?: number) {',
        '  return raw && raw > 0 ? raw : 15000;',
        '}',
      ].join('\n');
      fs.writeFileSync(targetFile, `${mutatedCode}\n`, 'utf8');

      const drift = lintCodeAnchors(store.listDocs('proj:demo'), projectRoot);
      expect(drift).toHaveLength(1);
      expect(drift[0]).toMatchObject({
        relPath: 'decisions/timeout.md',
        status: 'changed',
        currentLines: [1, 3],
      });
      expect(drift[0].currentText).toContain('15000');
    } finally {
      store.close();
    }
  });
});
