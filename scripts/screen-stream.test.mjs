import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { resolveBuildTarget, verifyPackagedScreenStream } from './screen-stream.mjs';

let root;
let resources;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'screen-stream-pack-'));
  resources = path.join(root, 'resources');
  mkdirSync(path.join(resources, 'screen-stream'), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function peExe(machine = 0x8664) {
  const bytes = Buffer.alloc(128);
  bytes.write('MZ', 0, 'latin1');
  bytes.writeUInt32LE(64, 60);
  bytes.write('PE\0\0', 64, 'latin1');
  bytes.writeUInt16LE(machine, 68);
  return bytes;
}

function machO(cpu) {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeInt32LE(cpu, 4);
  return bytes;
}

test('resolves Rust target triples from arch shorthands and explicit triples', () => {
  assert.equal(resolveBuildTarget('arm64', 'darwin', 'x64'), 'aarch64-apple-darwin');
  assert.equal(resolveBuildTarget('x64', 'darwin', 'arm64'), 'x86_64-apple-darwin');
  assert.equal(resolveBuildTarget('x64', 'win32', 'x64'), 'x86_64-pc-windows-msvc');
  assert.equal(resolveBuildTarget('x86_64-apple-darwin', 'darwin', 'arm64'), 'x86_64-apple-darwin');
  assert.throws(() => resolveBuildTarget(undefined, 'linux', 'x64'), /unsupported/);
});

test('a Windows package must carry an x64 screen-stream executable', () => {
  assert.throws(() => verifyPackagedScreenStream(resources, 'win32', 'x64'), /missing/);
  writeFileSync(path.join(resources, 'screen-stream/enso-screen-stream.exe'), peExe(0xaa64));
  assert.throws(() => verifyPackagedScreenStream(resources, 'win32', 'x64'), /not a Windows x64/);
  writeFileSync(path.join(resources, 'screen-stream/enso-screen-stream.exe'), peExe(0x8664));
  verifyPackagedScreenStream(resources, 'win32', 'x64');
});

test('a macOS package must carry a matching-arch Mach-O screen-stream binary', () => {
  assert.throws(() => verifyPackagedScreenStream(resources, 'darwin', 'arm64'), /missing/);
  writeFileSync(path.join(resources, 'screen-stream/enso-screen-stream'), machO(0x01000007));
  assert.throws(() => verifyPackagedScreenStream(resources, 'darwin', 'arm64'), /macOS arm64/);
  verifyPackagedScreenStream(resources, 'darwin', 'x64');
  writeFileSync(path.join(resources, 'screen-stream/enso-screen-stream'), machO(0x0100000c));
  verifyPackagedScreenStream(resources, 'darwin', 'arm64');
});

test('Linux packages must not carry the screen-stream helper', () => {
  assert.throws(() => verifyPackagedScreenStream(resources, 'linux', 'x64'), /linux package/);
  rmSync(path.join(resources, 'screen-stream'), { recursive: true });
  verifyPackagedScreenStream(resources, 'linux', 'x64');
});
