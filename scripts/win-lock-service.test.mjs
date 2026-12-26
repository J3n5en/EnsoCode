import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { sha256, verifyPackagedLockService } from './win-lock-service.mjs';

let root;
let resources;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'lock-service-pack-'));
  resources = path.join(root, 'resources');
  mkdirSync(path.join(resources, 'win-lock-service'), { recursive: true });
  mkdirSync(path.join(root, 'out/main'), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function exe(machine = 0x8664) {
  const bytes = Buffer.alloc(128);
  bytes.write('MZ', 0, 'latin1');
  bytes.writeUInt32LE(64, 60);
  bytes.write('PE\0\0', 64, 'latin1');
  bytes.writeUInt16LE(machine, 68);
  return bytes;
}
function put(bytes, hash = sha256(bytes)) {
  writeFileSync(path.join(resources, 'win-lock-service/enso-lock-screen.exe'), bytes);
  writeFileSync(path.join(root, 'out/main/lock-service.json'), JSON.stringify({ sha256: hash }));
}
const verify = (platform = 'win32') => verifyPackagedLockService(root, resources, platform);

test('a Windows package must carry the x64 service it recorded', () => {
  assert.throws(() => verify(), /missing/);
  put(exe(0xaa64));
  assert.throws(() => verify(), /not a Windows x64/);
  put(exe(), sha256(Buffer.from('other')));
  assert.throws(() => verify(), /does not match/);
  put(exe());
  verify();
});

test('Mac and Linux packages must not carry it', () => {
  assert.throws(() => verify('darwin'), /darwin package/);
  rmSync(path.join(resources, 'win-lock-service'), { recursive: true });
  verify('darwin');
  verify('linux');
});
