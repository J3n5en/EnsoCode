// premium relay 部署前的比对：本地构建出的二进制哈希 vs 服务器上正在跑的二进制哈希。
// 用法：node scripts/relay-deploy-decision.mjs <本地二进制> <线上哈希文件> <force: true|false>
// 输出 GitHub Actions 的 key=value 行（deploy / reason / local_hash），直接追加进 $GITHUB_OUTPUT。
// 线上哈希读不到或格式不对时按「需要部署」处理，不让比对本身成为失败点。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** sha256sum 的输出（`<hex>  -` 或单独的 hex）→ 小写 hex；不是合法 sha256 时返回 null */
export function parseRemoteHash(text) {
  const token =
    String(text ?? '')
      .trim()
      .split(/\s+/)[0] ?? '';
  return /^[0-9a-f]{64}$/i.test(token) ? token.toLowerCase() : null;
}

/** @returns {{ deploy: boolean, reason: 'forced' | 'remote-unknown' | 'changed' | 'unchanged' }} */
export function decideDeploy({ localHash, remoteHash, force }) {
  if (force) return { deploy: true, reason: 'forced' };
  if (!remoteHash) return { deploy: true, reason: 'remote-unknown' };
  return remoteHash === localHash
    ? { deploy: false, reason: 'unchanged' }
    : { deploy: true, reason: 'changed' };
}

function readOptional(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [binary, remoteFile, force] = process.argv.slice(2);
  if (!binary || !remoteFile) {
    console.error('usage: relay-deploy-decision.mjs <binary> <remote-hash-file> [true|false]');
    process.exit(2);
  }
  const localHash = createHash('sha256').update(readFileSync(binary)).digest('hex');
  const { deploy, reason } = decideDeploy({
    localHash,
    remoteHash: parseRemoteHash(readOptional(remoteFile)),
    force: force === 'true',
  });
  console.log(`deploy=${deploy}\nreason=${reason}\nlocal_hash=${localHash}`);
}
