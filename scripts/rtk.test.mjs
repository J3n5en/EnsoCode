import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { parseManifest, prepareRtk, resourceBinaryPath, targetFor } from './rtk.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = parseManifest(
  JSON.parse(await readFile(path.join(root, 'resources', 'rtk', 'manifest.json'), 'utf8'))
);

test('maps supported Node platform and architecture to the pinned official asset', () => {
  const expected = new Map([
    ['darwin-arm64', 'rtk-aarch64-apple-darwin.tar.gz'],
    ['darwin-x64', 'rtk-x86_64-apple-darwin.tar.gz'],
    ['linux-arm64', 'rtk-aarch64-unknown-linux-gnu.tar.gz'],
    ['linux-x64', 'rtk-x86_64-unknown-linux-musl.tar.gz'],
    ['win32-x64', 'rtk-x86_64-pc-windows-msvc.zip'],
  ]);
  for (const [key, asset] of expected) {
    const [platform, arch] = key.split('-');
    assert.equal(targetFor(manifest, platform, arch).asset, asset);
  }
  assert.equal(
    resourceBinaryPath('/repo', 'win32', 'x64'),
    path.join('/repo', 'resources', 'rtk', 'win32-x64', 'rtk.exe')
  );
});

test('rejects unsupported targets instead of falling back to the host binary', () => {
  assert.throws(() => targetFor(manifest, 'linux', 'ia32'), /Unsupported RTK target/);
  assert.throws(() => resourceBinaryPath('/repo', 'darwin', 'universal'), /Unsupported RTK target/);
});

test('rejects an unpinned or malformed manifest before downloading', () => {
  assert.throws(
    () => parseManifest({ ...manifest, version: 'latest' }),
    /Invalid RTK manifest version/
  );
  assert.throws(
    () =>
      parseManifest({
        ...manifest,
        targets: {
          ...manifest.targets,
          'darwin-arm64': { ...manifest.targets['darwin-arm64'], sha256: 'not-a-sha' },
        },
      }),
    /Invalid SHA-256/
  );
});

test('does not leave an executable behind when archive verification fails', async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'enso-rtk-'));
  try {
    await assert.rejects(
      prepareRtk({
        root: temporaryRoot,
        platform: 'darwin',
        arch: 'arm64',
        manifest,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          arrayBuffer: async () => Buffer.from('not the official archive'),
        }),
      }),
      /archive SHA-256 mismatch/
    );
    await assert.rejects(
      readFile(resourceBinaryPath(temporaryRoot, 'darwin', 'arm64')),
      (error) => error.code === 'ENOENT'
    );
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test('bounds a stalled download with an abort timeout', async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'enso-rtk-timeout-'));
  try {
    await assert.rejects(
      prepareRtk({
        root: temporaryRoot,
        platform: 'darwin',
        arch: 'arm64',
        manifest,
        downloadTimeoutMs: 5,
        retryDelaysMs: [0, 0, 0],
        fetchImpl: async (_url, { signal }) =>
          new Promise((_resolve, reject) => {
            // AbortSignal.timeout 的计时器是 unref 的，Node 测试运行器会把事件循环当成已经空了。
            const keepAlive = setInterval(() => {}, 1_000);
            signal.addEventListener(
              'abort',
              () => {
                clearInterval(keepAlive);
                reject(signal.reason);
              },
              { once: true }
            );
          }),
      }),
      /Timed out downloading RTK.*after 5ms/
    );
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

function tarGz(name, content) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 'utf8');
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  const body = Buffer.alloc(Math.ceil(content.length / 512) * 512);
  content.copy(body);
  return gzipSync(Buffer.concat([header, body, Buffer.alloc(1024)]));
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const fakeBinary = Buffer.from('#!/bin/sh\necho rtk\n');
const fakeArchive = tarGz('rtk', fakeBinary);
const fakeManifest = parseManifest({
  ...manifest,
  targets: {
    ...manifest.targets,
    'darwin-arm64': {
      ...manifest.targets['darwin-arm64'],
      sha256: sha256(fakeArchive),
      binarySha256: sha256(fakeBinary),
    },
  },
});

const httpStatus = (status) => ({ ok: false, status, arrayBuffer: async () => new ArrayBuffer(0) });
const archiveResponse = { ok: true, status: 200, arrayBuffer: async () => fakeArchive };

async function prepareWithResponses(responses, t) {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'enso-rtk-retry-'));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const warnings = [];
  t.mock.method(console, 'warn', (line) => warnings.push(line));
  const calls = [];
  const result = prepareRtk({
    root: temporaryRoot,
    platform: 'darwin',
    arch: 'arm64',
    manifest: fakeManifest,
    retryDelaysMs: [0, 0, 0],
    fetchImpl: async (url) => {
      calls.push(url);
      const next = responses[Math.min(calls.length, responses.length) - 1];
      if (next instanceof Error) throw next;
      return next;
    },
  });
  return { result, calls, warnings, temporaryRoot };
}

test('retries transient network errors and nonstandard statuses until the download succeeds', async (t) => {
  const { result, calls, warnings, temporaryRoot } = await prepareWithResponses(
    [new TypeError('fetch failed'), httpStatus(618), httpStatus(503), archiveResponse],
    t
  );
  const destination = await result;
  assert.equal(destination, resourceBinaryPath(temporaryRoot, 'darwin', 'arm64'));
  assert.deepEqual(await readFile(destination), fakeBinary);
  assert.equal(calls.length, 4);
  assert.equal(warnings.length, 3);
  assert.match(warnings[0], /fetch failed.*1\/4/);
  assert.match(warnings[1], /HTTP 618.*2\/4/);
});

test('gives up after the bounded number of attempts with the original error', async (t) => {
  const { result, calls } = await prepareWithResponses([httpStatus(618)], t);
  await assert.rejects(
    result,
    /^Error: Failed to download RTK rtk-aarch64-apple-darwin\.tar\.gz: HTTP 618$/
  );
  assert.equal(calls.length, 4);
});

test('does not retry a deterministic client error such as 404', async (t) => {
  const { result, calls, warnings } = await prepareWithResponses(
    [httpStatus(404), archiveResponse],
    t
  );
  await assert.rejects(result, /HTTP 404/);
  assert.equal(calls.length, 1);
  assert.equal(warnings.length, 0);
});
