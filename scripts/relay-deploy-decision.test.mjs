import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./relay-deploy-decision.mjs', import.meta.url));

/** 临时目录放一个假二进制和线上哈希文件，按 CI 同款命令跑脚本，返回解析后的输出 */
function run(t, { remote, force = 'false', binary = 'relay-binary-v1' }) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-deploy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'enso-relay');
  writeFileSync(bin, binary);
  const remoteFile = join(dir, 'remote.sha256');
  if (remote !== undefined) writeFileSync(remoteFile, remote);
  const out = execFileSync('node', [SCRIPT, bin, remoteFile, force], { encoding: 'utf8' });
  return Object.fromEntries(
    out
      .trim()
      .split('\n')
      .map((line) => line.split('='))
  );
}

const sha = (text) => createHash('sha256').update(text).digest('hex');

test('线上哈希文件不存在：需要部署', (t) => {
  const out = run(t, {});
  assert.equal(out.deploy, 'true');
  assert.equal(out.reason, 'remote-unknown');
  assert.equal(out.local_hash, sha('relay-binary-v1'));
});

test('线上哈希为空或不是 sha256（ssh 失败、文件不存在的报错）：需要部署', (t) => {
  for (const remote of ['', '\n', 'sha256sum: /x: No such file or directory', 'abc123  -']) {
    const out = run(t, { remote });
    assert.deepEqual([out.deploy, out.reason], ['true', 'remote-unknown'], remote);
  }
});

test('线上与本地一致：跳过，兼容 sha256sum 输出格式与大小写', (t) => {
  const hash = sha('relay-binary-v1');
  for (const remote of [hash, `${hash}  -\n`, `  ${hash.toUpperCase()}\n`]) {
    const out = run(t, { remote });
    assert.deepEqual([out.deploy, out.reason], ['false', 'unchanged'], remote);
  }
});

test('线上与本地不同：需要部署', (t) => {
  const out = run(t, { remote: `${sha('relay-binary-v0')}  -\n` });
  assert.deepEqual([out.deploy, out.reason], ['true', 'changed']);
});

test('强制部署：即使线上一致也部署', (t) => {
  const out = run(t, { remote: sha('relay-binary-v1'), force: 'true' });
  assert.deepEqual([out.deploy, out.reason], ['true', 'forced']);
});

test('缺参数时退出码非零', () => {
  assert.throws(() => execFileSync('node', [SCRIPT], { stdio: 'ignore' }));
});
