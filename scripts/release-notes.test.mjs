import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { generate } from './release-notes.mjs';

const SCRIPT = fileURLToPath(new URL('./release-notes.mjs', import.meta.url));

const BASE = {
  prev: 'v0.3.15',
  head: '0123456789abcdef',
  version: '0.3.16-beta.99',
  ipa: 'demo.ipa',
  repo: 'J3n5en/EnsoCode',
};

const INTRO_NEW =
  '内测版本（预发布）0.3.16-beta.99，由 main 上的 0123456 自动构建，只推送给内测渠道用户。';
const INTRO_OLD =
  '内测版本（预发布），由 main 上的 0123456 自动构建，只推送给在设置里把「更新渠道」选为「内测版」的用户。';
const IOS =
  'iOS：`demo.ipa` 是**未签名**的 ipa（文件名里 ios- 之后是 iOS 版本号与构建号），不能直接安装，需自行重签（AltStore、Sideloadly 或自有证书）。';

function run(commits, { opts = {}, fetchTitle, listCommits } = {}) {
  return generate(
    { ...BASE, ...opts },
    {
      listCommits: listCommits ?? (() => commits),
      fetchTitle:
        fetchTitle ??
        (() => {
          throw new Error('unexpected fetch');
        }),
    }
  );
}

test('按 conventional 前缀分组，顺序固定，组标题带条目数', () => {
  const { body, fallback } = run([
    'fix!: 修复A',
    '随便一句无前缀',
    'perf(render): 性能A',
    'feat(scope): 功能A',
    'refactor: 维护A',
    'Feat: 功能B',
    'chore(deps): 维护B',
    'wip: 其他也去前缀',
    'docs: 维护C',
    'build: 维护D',
    'ci: 维护E',
    'test(unit): 维护F',
    'style: 维护G',
  ]);
  assert.equal(fallback, false);
  assert.equal(
    body,
    `${INTRO_NEW}

## 新功能 (2)

- 功能A
- 功能B

## 修复 (1)

- 修复A

## 性能 (1)

- 性能A

## 维护 (7)

- 维护A
- 维护B
- 维护C
- 维护D
- 维护E
- 维护F
- 维护G

## 其他 (2)

- 随便一句无前缀
- 其他也去前缀

${IOS}
`
  );
});

test('0 条的组不输出', () => {
  const { body } = run(['perf: 只此一条']);
  assert.equal(body.includes('## 性能 (1)'), true);
  assert.equal(body.includes('- 只此一条'), true);
  for (const name of ['新功能', '修复', '维护', '其他']) {
    assert.equal(body.includes(`## ${name}`), false);
  }
});

test('subject 没有 (#N) 时用去掉前缀的原文，不加全角尾缀', () => {
  const { body } = run(['记一笔没有编号的改动']);
  assert.match(body, /^- 记一笔没有编号的改动$/m);
  assert.equal(body.includes('（#'), false);
});

test('PR 标题优先于 subject，去掉前缀，同一个号只查一次', () => {
  const seen = [];
  const { body, fallback } = run(
    ['chore: 旧主题 (#7)', 'fix: 同一个号 (#7)', 'docs: 无编号的说明'],
    {
      fetchTitle(n) {
        seen.push(n);
        return 'feat(scope)!: 保持：后文';
      },
    }
  );
  assert.equal(fallback, false);
  assert.deepEqual(seen, [7]);
  assert.equal(body.includes('旧主题'), false);
  assert.equal(body.includes('同一个号'), false);
  assert.match(body, /## 新功能 \(2\)\n\n- 保持：后文（#7）\n- 保持：后文（#7）/);
  assert.match(body, /## 维护 \(1\)\n\n- 无编号的说明/);
  assert.equal(body.includes('## 修复'), false);
});

test('只保留 git log 顺序的最新 50 条', () => {
  const commits = Array.from({ length: 60 }, (_, i) => `feat: item ${i}`);
  const { body } = run(commits);
  const bullets = body.split('\n').filter((line) => line.startsWith('- '));
  assert.equal(bullets.length, 50);
  assert.equal(bullets[0], '- item 0');
  assert.equal(bullets[49], '- item 49');
  assert.equal(body.includes('item 50'), false);
  assert.match(body, /## 新功能 \(50\)/);
});

test('PR 标题最多查 50 次', () => {
  const commits = Array.from({ length: 55 }, (_, i) => `feat: t (#${i + 1})`);
  let calls = 0;
  const { fallback } = run(commits, {
    fetchTitle() {
      calls += 1;
      return 'feat: 标题';
    },
  });
  assert.equal(fallback, false);
  assert.equal(calls, 50);
});

test('prev 为空或范围内无提交时只有新引言和 iOS 行', () => {
  const expected = `${INTRO_NEW}\n\n${IOS}\n`;
  assert.equal(run([], { opts: { prev: '' } }).body, expected);
  assert.equal(run([]).body, expected);
  assert.equal(run([]).fallback, false);
});

test('任一 PR 标题查询失败就整篇回退旧格式', () => {
  const commits = ['feat: 一 (#1)', 'fix: 二 (#2)'];
  let calls = 0;
  const { body, fallback, reason } = run(commits, {
    fetchTitle(n) {
      calls += 1;
      if (n === 2) throw new Error('HTTP 404');
      return 'feat: 不该出现';
    },
  });
  assert.equal(fallback, true);
  assert.equal(calls, 2);
  assert.match(reason, /HTTP 404/);
  assert.equal(body.includes('不该出现'), false);
  assert.equal(body.includes('只推送给内测渠道用户'), false);
  assert.equal(
    body,
    `${INTRO_OLD}

${IOS}

## 自 v0.3.15 以来的提交

- feat: 一 (#1)
- fix: 二 (#2)
`
  );
});

test('git 列表失败时回退旧格式且不抛', () => {
  let fetched = false;
  const { body, fallback, reason } = run([], {
    listCommits() {
      throw new Error('git failed');
    },
    fetchTitle() {
      fetched = true;
      return 'feat: 不该查';
    },
  });
  assert.equal(fallback, true);
  assert.equal(fetched, false);
  assert.match(reason, /git failed/);
  assert.match(body, new RegExp(`^${INTRO_OLD}`));
  assert.equal(body.includes(IOS), true);
  assert.equal(body.includes('只推送给内测渠道用户'), false);
  assert.equal(body.includes('不该查'), false);
});

test('没有 --repo 时不查 PR，回退旧格式', () => {
  let fetched = false;
  const { body, fallback, reason } = run(['feat: 原文 (#3)'], {
    opts: { repo: '' },
    fetchTitle() {
      fetched = true;
      return 'feat: 不该出现';
    },
  });
  assert.equal(fallback, true);
  assert.equal(fetched, false);
  assert.match(reason, /missing --repo/);
  assert.match(body, /^- feat: 原文 \(#3\)$/m);
  assert.equal(body.includes('不该出现'), false);
});

test('参数错误 exit 1，不写正文', () => {
  const missing = spawnSync(process.execPath, [SCRIPT, 'generate', '--version', '1'], {
    encoding: 'utf8',
  });
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /usage/);

  const unknown = spawnSync(process.execPath, [SCRIPT, 'nope'], { encoding: 'utf8' });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /usage/);
});
