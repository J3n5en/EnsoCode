import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  androidFeedFilename,
  buildAndroidFeed,
  computeVersionCode,
  extractAndroidArtifactFilename,
  parseAndroidFeedJson,
  parseCliArgs,
  validateAndroidFeed,
} from './generate-android-feed.mjs';

const SCRIPT = fileURLToPath(new URL('./generate-android-feed.mjs', import.meta.url));

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

test('computeVersionCode is deterministic and strictly monotonic across beta and stable releases', () => {
  const seq = [
    computeVersionCode('0.3.15-beta.1'),
    computeVersionCode('0.3.15-beta.201'),
    computeVersionCode('0.3.15'),
    computeVersionCode('0.3.16-beta.1'),
    computeVersionCode('0.3.16-beta.2'),
    computeVersionCode('0.3.16-beta.9998'),
    computeVersionCode('0.3.16'),
    computeVersionCode('0.4.0-beta.1'),
    computeVersionCode('0.4.0'),
    computeVersionCode('1.0.0-beta.1'),
    computeVersionCode('1.0.0'),
  ];

  for (let i = 1; i < seq.length; i++) {
    assert.ok(seq[i] > seq[i - 1], `expected seq[${i}]=${seq[i]} > seq[${i - 1}]=${seq[i - 1]}`);
  }
  assert.equal(computeVersionCode('v0.3.16'), computeVersionCode('0.3.16'));
  assert.equal(computeVersionCode('0.3.16'), 3_169_999);
  assert.equal(computeVersionCode('0.3.16-beta.12'), 3_160_012);
  assert.equal(computeVersionCode('0.3.16-pr.abc', { runNumber: 42 }), 3_160_042);

  assert.throws(() => computeVersionCode('not-a-version'), /non-semver/);
  assert.throws(() => computeVersionCode('0.3.16-beta.0'), /Unsupported prerelease/);
  assert.throws(() => computeVersionCode('0.3.16-beta.9999'), /out of range/);
  assert.throws(() => computeVersionCode('21.0.0'), /bounds/);
});

test('androidFeedFilename maps stable/latest and beta channels', () => {
  assert.equal(androidFeedFilename('stable'), 'latest-android.json');
  assert.equal(androidFeedFilename('latest'), 'latest-android.json');
  assert.equal(androidFeedFilename('beta'), 'beta-android.json');
  assert.throws(() => androidFeedFilename('nightly'), /Unknown Android channel/);
});

test('buildAndroidFeed hashes APK, formats download URL, and validates output', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'android-feed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const apkBytes = Buffer.from('PK\x03\x04fake-signed-android-apk-payload');
  const apkPath = join(dir, 'EnsoCode-0.3.16-android.apk');
  writeFileSync(apkPath, apkBytes);

  const feed = await buildAndroidFeed({
    apkPath,
    versionName: 'v0.3.16',
    channel: 'stable',
    repo: 'J3n5en/EnsoCode',
    releaseNotes: 'Fix remote screen PiP',
    publishedAt: '2026-04-15T08:00:00.000Z',
  });

  assert.deepEqual(feed, {
    versionName: '0.3.16',
    versionCode: 3_169_999,
    channel: 'stable',
    sha256: sha256Hex(apkBytes),
    size: apkBytes.length,
    url: 'https://github.com/J3n5en/EnsoCode/releases/download/v0.3.16/EnsoCode-0.3.16-android.apk',
    releaseNotes: 'Fix remote screen PiP',
    publishedAt: '2026-04-15T08:00:00.000Z',
  });
});

test('validateAndroidFeed and extractAndroidArtifactFilename reject malformed or unsafe feeds', () => {
  const valid = {
    versionName: '0.3.16-beta.5',
    versionCode: 3_160_005,
    channel: 'beta',
    sha256: 'a'.repeat(64),
    size: 123456,
    url: 'EnsoCode-0.3.16-beta.5-android.apk',
    releaseNotes: '',
    publishedAt: '2026-04-15T08:00:00.000Z',
  };

  assert.deepEqual(validateAndroidFeed(valid), valid);
  const voiceKeyMinimal = {
    versionCode: 3_169_999,
    versionName: '0.3.16',
    url: 'https://github.com/J3n5en/EnsoCode/releases/download/v0.3.16/EnsoCode-0.3.16-android.apk',
    sha256: 'b'.repeat(64),
    size: 987654,
  };
  assert.deepEqual(validateAndroidFeed(voiceKeyMinimal), voiceKeyMinimal);
  assert.throws(
    () => validateAndroidFeed(voiceKeyMinimal, 'latest-android.json', { requireExtended: true }),
    /channel/
  );
  assert.equal(
    extractAndroidArtifactFilename(
      'https://github.com/J3n5en/EnsoCode/releases/download/v0.3.16/EnsoCode-0.3.16-android.apk'
    ),
    'EnsoCode-0.3.16-android.apk'
  );
  assert.equal(
    extractAndroidArtifactFilename('EnsoCode-0.3.16-android.apk'),
    'EnsoCode-0.3.16-android.apk'
  );

  assert.throws(() => validateAndroidFeed({ ...valid, versionName: 'v0.3.16' }), /versionName/);
  assert.throws(() => validateAndroidFeed({ ...valid, versionCode: 0 }), /versionCode/);
  assert.throws(() => validateAndroidFeed({ ...valid, channel: 'latest' }), /channel/);
  assert.throws(() => validateAndroidFeed({ ...valid, sha256: 'ABC' }), /sha256/);
  assert.throws(() => validateAndroidFeed({ ...valid, size: 0 }), /size/);
  assert.throws(
    () => validateAndroidFeed({ ...valid, url: 'http://example.com/a.apk' }),
    /https:\/\//
  );
  assert.throws(
    () => validateAndroidFeed({ ...valid, url: '../escape.apk' }),
    /unsafe artifact filename/
  );
  assert.throws(() => validateAndroidFeed({ ...valid, releaseNotes: null }), /releaseNotes/);
  assert.throws(() => validateAndroidFeed({ ...valid, publishedAt: 'yesterday' }), /publishedAt/);
  assert.throws(() => parseAndroidFeedJson('{bad json', 'beta-android.json'), /invalid JSON/);
});

test('CLI generates, writes, and validates feed end-to-end and outputs version-code', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'android-feed-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const codeOut = execFileSync(
    process.execPath,
    [SCRIPT, 'version-code', '0.3.16-beta.7', '--run-number', '99'],
    { encoding: 'utf8' }
  ).trim();
  assert.equal(codeOut, '3160007');

  const apkPath = join(dir, 'EnsoCode-0.3.16-beta.7-android.apk');
  const notesPath = join(dir, 'notes.md');
  const outPath = join(dir, 'beta-android.json');
  writeFileSync(apkPath, Buffer.from('beta-apk-contents'));
  writeFileSync(notesPath, '## 更新\n- Android 原生壳\n');

  execFileSync(
    process.execPath,
    [
      SCRIPT,
      'generate',
      '--apk',
      apkPath,
      '--version',
      '0.3.16-beta.7',
      '--version-code',
      codeOut,
      '--channel',
      'beta',
      '--repo',
      'J3n5en/EnsoCode',
      '--tag',
      'v0.3.16-beta.7',
      '--release-notes-file',
      notesPath,
      '--published-at',
      '2026-04-15T10:00:00.000Z',
      '--out',
      outPath,
    ],
    { encoding: 'utf8' }
  );

  const written = parseAndroidFeedJson(readFileSync(outPath, 'utf8'), 'beta-android.json');
  assert.equal(written.versionCode, 3_160_007);
  assert.equal(written.releaseNotes, '## 更新\n- Android 原生壳');

  const validateOut = execFileSync(process.execPath, [SCRIPT, 'validate', outPath], {
    encoding: 'utf8',
  });
  assert.match(validateOut, /\[android-feed\] OK beta-android\.json v0\.3\.16-beta\.7/);

  const parsedArgs = parseCliArgs([
    'generate',
    '--apk',
    apkPath,
    '--version',
    '0.3.16',
    '--channel',
    'stable',
  ]);
  assert.equal(parsedArgs.channel, 'stable');
});
