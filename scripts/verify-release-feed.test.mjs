import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_CONCURRENCY,
  parseCliArgs,
  parseContentRangeTotal,
  parseFeedYaml,
  verifyLocalReleaseDir,
  verifyRemoteRelease,
} from './verify-release-feed.mjs';

const BASE_URL = 'https://github.com/J3n5en/EnsoCode/releases/download/v0.3.15';

function sha512Base64(content) {
  return createHash('sha512').update(content).digest('base64');
}

function makeFeedYaml({ version, files, path, sha512 }) {
  const lines = [`version: ${version}`, 'files:'];
  for (const file of files) {
    lines.push(`  - url: ${file.url}`);
    lines.push(`    sha512: ${file.sha512}`);
    lines.push(`    size: ${file.size}`);
  }
  if (path) lines.push(`path: ${path}`);
  if (sha512) lines.push(`sha512: ${sha512}`);
  lines.push("releaseDate: '2026-04-01T12:00:00.000Z'");
  return `${lines.join('\n')}\n`;
}

function mockResponse({ status = 200, headers = {}, body = '' }) {
  const normalized = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  let cancelled = false;
  return {
    status,
    headers: {
      get: (name) => normalized.get(name.toLowerCase()) ?? null,
    },
    body: {
      cancel: async () => {
        cancelled = true;
      },
      get cancelled() {
        return cancelled;
      },
    },
    text: async () => body,
  };
}

function makeStandardFeeds(version = '0.3.15', overrides = {}) {
  return {
    'latest.yml':
      overrides['latest.yml'] ??
      makeFeedYaml({
        version,
        files: [{ url: `EnsoCode-Setup-${version}.exe`, sha512: 'win-hash==', size: 1000 }],
        path: `EnsoCode-Setup-${version}.exe`,
        sha512: 'win-hash==',
      }),
    'latest-mac.yml':
      overrides['latest-mac.yml'] ??
      makeFeedYaml({
        version,
        files: [
          { url: `EnsoCode-${version}-arm64-mac.zip`, sha512: 'mac-arm-zip==', size: 2000 },
          { url: `EnsoCode-${version}-arm64.dmg`, sha512: 'mac-arm-dmg==', size: 2500 },
          { url: `EnsoCode-${version}-x64-mac.zip`, sha512: 'mac-x64-zip==', size: 2100 },
          { url: `EnsoCode-${version}-x64.dmg`, sha512: 'mac-x64-dmg==', size: 2600 },
        ],
        path: `EnsoCode-${version}-arm64-mac.zip`,
        sha512: 'mac-arm-zip==',
      }),
    'latest-linux.yml':
      overrides['latest-linux.yml'] ??
      makeFeedYaml({
        version,
        files: [{ url: `EnsoCode-${version}.AppImage`, sha512: 'linux-hash==', size: 3000 }],
        path: `EnsoCode-${version}.AppImage`,
        sha512: 'linux-hash==',
      }),
  };
}

test('remote happy path: verifies all 3 platform feeds, version parity, and artifact sizes via HEAD', async () => {
  const feeds = makeStandardFeeds('0.3.15');
  const sizes = {
    'EnsoCode-Setup-0.3.15.exe': 1000,
    'EnsoCode-0.3.15-arm64-mac.zip': 2000,
    'EnsoCode-0.3.15-arm64.dmg': 2500,
    'EnsoCode-0.3.15-x64-mac.zip': 2100,
    'EnsoCode-0.3.15-x64.dmg': 2600,
    'EnsoCode-0.3.15.AppImage': 3000,
  };

  let inFlight = 0;
  let maxInFlight = 0;
  const fetchImpl = async (url, init) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;

    const name = url.split('/').pop();
    if (init.method === 'GET' && feeds[name]) {
      return mockResponse({ status: 200, body: feeds[name] });
    }
    if (init.method === 'HEAD' && sizes[name] !== undefined) {
      return mockResponse({ status: 200, headers: { 'content-length': sizes[name] } });
    }
    return mockResponse({ status: 404 });
  };

  const result = await verifyRemoteRelease({
    baseUrl: BASE_URL,
    expectedVersion: '0.3.15',
    fetchImpl,
  });

  assert.equal(result.ok, true);
  assert.equal(result.version, '0.3.15');
  assert.equal(result.feeds.length, 3);
  assert.equal(result.artifacts.length, 6);
  assert.ok(result.artifacts.every((a) => a.ok && a.method === 'HEAD'));
  assert.ok(maxInFlight <= DEFAULT_CONCURRENCY, `maxInFlight=${maxInFlight} exceeded limit`);
});

test('remote version mismatch fails hard across platforms', async () => {
  const feeds = makeStandardFeeds('0.3.15', {
    'latest-linux.yml': makeFeedYaml({
      version: '0.3.14',
      files: [{ url: 'EnsoCode-0.3.14.AppImage', sha512: 'linux-hash==', size: 3000 }],
    }),
  });

  const fetchImpl = async (url, init) => {
    const name = url.split('/').pop();
    if (init.method === 'GET' && feeds[name]) {
      return mockResponse({ status: 200, body: feeds[name] });
    }
    return mockResponse({ status: 200, headers: { 'content-length': 1000 } });
  };

  const result = await verifyRemoteRelease({ baseUrl: BASE_URL, fetchImpl });
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((e) => e.includes('latest-linux.yml') && e.includes('version mismatch'))
  );
});

test('remote missing feed fails hard', async () => {
  const feeds = makeStandardFeeds('0.3.15');
  delete feeds['latest-linux.yml'];

  const fetchImpl = async (url, init) => {
    const name = url.split('/').pop();
    if (init.method === 'GET' && feeds[name]) {
      return mockResponse({ status: 200, body: feeds[name] });
    }
    if (init.method === 'HEAD') {
      return mockResponse({ status: 200, headers: { 'content-length': 1000 } });
    }
    return mockResponse({ status: 404 });
  };

  const result = await verifyRemoteRelease({ baseUrl: BASE_URL, fetchImpl });
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some(
      (e) => e.includes('Missing required feed "latest-linux.yml"') && e.includes('404')
    )
  );
});

test('remote missing artifact (HTTP 404) fails hard', async () => {
  const feeds = makeStandardFeeds('0.3.15');
  const fetchImpl = async (url, init) => {
    const name = url.split('/').pop();
    if (init.method === 'GET' && feeds[name]) {
      return mockResponse({ status: 200, body: feeds[name] });
    }
    if (init.method === 'HEAD') {
      if (name === 'EnsoCode-0.3.15-x64.dmg') return mockResponse({ status: 404 });
      const sizeMap = {
        'EnsoCode-Setup-0.3.15.exe': 1000,
        'EnsoCode-0.3.15-arm64-mac.zip': 2000,
        'EnsoCode-0.3.15-arm64.dmg': 2500,
        'EnsoCode-0.3.15-x64-mac.zip': 2100,
        'EnsoCode-0.3.15.AppImage': 3000,
      };
      return mockResponse({ status: 200, headers: { 'content-length': sizeMap[name] } });
    }
    return mockResponse({ status: 404 });
  };

  const result = await verifyRemoteRelease({ baseUrl: BASE_URL, fetchImpl });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('EnsoCode-0.3.15-x64.dmg') && e.includes('404')));
});

test('remote size mismatch fails hard', async () => {
  const feeds = makeStandardFeeds('0.3.15');
  const fetchImpl = async (url, init) => {
    const name = url.split('/').pop();
    if (init.method === 'GET' && feeds[name]) {
      return mockResponse({ status: 200, body: feeds[name] });
    }
    if (init.method === 'HEAD') {
      const sizes = {
        'EnsoCode-Setup-0.3.15.exe': 999, // truncated!
        'EnsoCode-0.3.15-arm64-mac.zip': 2000,
        'EnsoCode-0.3.15-arm64.dmg': 2500,
        'EnsoCode-0.3.15-x64-mac.zip': 2100,
        'EnsoCode-0.3.15-x64.dmg': 2600,
        'EnsoCode-0.3.15.AppImage': 3000,
      };
      return mockResponse({ status: 200, headers: { 'content-length': sizes[name] } });
    }
    return mockResponse({ status: 404 });
  };

  const result = await verifyRemoteRelease({ baseUrl: BASE_URL, fetchImpl });
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some(
      (e) =>
        e.includes('EnsoCode-Setup-0.3.15.exe') &&
        e.includes('expected 1000') &&
        e.includes('got 999')
    )
  );
});

test('remote HEAD missing Content-Length falls back to Range: bytes=0-0 and validates Content-Range', async () => {
  const feeds = makeStandardFeeds('0.3.15');
  const sizes = {
    'EnsoCode-Setup-0.3.15.exe': 1000,
    'EnsoCode-0.3.15-arm64-mac.zip': 2000,
    'EnsoCode-0.3.15-arm64.dmg': 2500,
    'EnsoCode-0.3.15-x64-mac.zip': 2100,
    'EnsoCode-0.3.15-x64.dmg': 2600,
    'EnsoCode-0.3.15.AppImage': 3000,
  };
  const rangeRequests = [];

  const fetchImpl = async (url, init) => {
    const name = url.split('/').pop();
    if (init.method === 'GET' && !init.headers?.Range && feeds[name]) {
      return mockResponse({ status: 200, body: feeds[name] });
    }
    if (init.method === 'HEAD') {
      // Simulate CDN omitting Content-Length for mac artifacts.
      if (name.includes('arm64')) {
        return mockResponse({ status: 200, headers: {} });
      }
      return mockResponse({ status: 200, headers: { 'content-length': sizes[name] } });
    }
    if (init.method === 'GET' && init.headers?.Range === 'bytes=0-0') {
      rangeRequests.push(name);
      return mockResponse({
        status: 206,
        headers: { 'content-range': `bytes 0-0/${sizes[name]}` },
      });
    }
    return mockResponse({ status: 404 });
  };

  const result = await verifyRemoteRelease({ baseUrl: BASE_URL, fetchImpl });
  assert.equal(result.ok, true);
  assert.deepEqual(rangeRequests.sort(), [
    'EnsoCode-0.3.15-arm64-mac.zip',
    'EnsoCode-0.3.15-arm64.dmg',
  ]);
  const fallbackItems = result.artifacts.filter((a) => a.url.includes('arm64'));
  assert.ok(fallbackItems.every((a) => a.method === 'RANGE' && a.ok));
});

test('remote Range fallback detects size mismatch and timeout', async () => {
  const feeds = {
    'latest.yml': makeFeedYaml({
      version: '0.3.15',
      files: [{ url: 'EnsoCode-Setup-0.3.15.exe', sha512: 'h==', size: 1000 }],
    }),
  };

  const mismatchResult = await verifyRemoteRelease({
    baseUrl: BASE_URL,
    feeds: ['latest.yml'],
    fetchImpl: async (url, init) => {
      if (url.endsWith('latest.yml'))
        return mockResponse({ status: 200, body: feeds['latest.yml'] });
      if (init.method === 'HEAD') return mockResponse({ status: 200, headers: {} });
      return mockResponse({ status: 206, headers: { 'content-range': 'bytes 0-0/1234' } });
    },
  });
  assert.equal(mismatchResult.ok, false);
  assert.ok(
    mismatchResult.errors.some((e) => e.includes('Range fallback') && e.includes('got 1234'))
  );

  const timeoutResult = await verifyRemoteRelease({
    baseUrl: BASE_URL,
    feeds: ['latest.yml'],
    timeoutMs: 25,
    fetchImpl: async (url, init) => {
      if (url.endsWith('latest.yml'))
        return mockResponse({ status: 200, body: feeds['latest.yml'] });
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      });
    },
  });
  assert.equal(timeoutResult.ok, false);
  assert.ok(timeoutResult.errors.some((e) => e.includes('timeout after 25ms')));
});

test('local-dir check validates feeds, byte size, sha512, and catches corruption/missing files', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-release-local-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const winBytes = Buffer.from('windows-installer-bytes');
  const macBytes = Buffer.from('macos-zip-archive-bytes-longer');
  const linuxBytes = Buffer.from('linux-appimage-payload');

  writeFileSync(join(dir, 'EnsoCode-Setup-0.3.16-beta.1.exe'), winBytes);
  writeFileSync(join(dir, 'EnsoCode-0.3.16-beta.1-arm64-mac.zip'), macBytes);
  writeFileSync(join(dir, 'EnsoCode-0.3.16-beta.1.AppImage'), linuxBytes);

  writeFileSync(
    join(dir, 'beta.yml'),
    makeFeedYaml({
      version: '0.3.16-beta.1',
      files: [
        {
          url: 'EnsoCode-Setup-0.3.16-beta.1.exe',
          sha512: sha512Base64(winBytes),
          size: winBytes.length,
        },
      ],
      path: 'EnsoCode-Setup-0.3.16-beta.1.exe',
      sha512: sha512Base64(winBytes),
    })
  );
  writeFileSync(
    join(dir, 'beta-mac.yml'),
    makeFeedYaml({
      version: '0.3.16-beta.1',
      files: [
        {
          url: 'EnsoCode-0.3.16-beta.1-arm64-mac.zip',
          sha512: sha512Base64(macBytes),
          size: macBytes.length,
        },
      ],
      path: 'EnsoCode-0.3.16-beta.1-arm64-mac.zip',
      sha512: sha512Base64(macBytes),
    })
  );
  writeFileSync(
    join(dir, 'beta-linux.yml'),
    makeFeedYaml({
      version: '0.3.16-beta.1',
      files: [
        {
          url: 'EnsoCode-0.3.16-beta.1.AppImage',
          sha512: sha512Base64(linuxBytes),
          size: linuxBytes.length,
        },
      ],
      path: 'EnsoCode-0.3.16-beta.1.AppImage',
      sha512: sha512Base64(linuxBytes),
    })
  );

  const okResult = await verifyLocalReleaseDir({
    localDir: dir,
    channel: 'beta',
    expectedVersion: '0.3.16-beta.1',
  });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.artifacts.length, 3);
  assert.ok(okResult.artifacts.every((a) => a.ok && a.sha512Verified));

  // Same size, corrupted contents -> sha512 mismatch must fail.
  const corrupted = Buffer.from('X'.repeat(linuxBytes.length));
  writeFileSync(join(dir, 'EnsoCode-0.3.16-beta.1.AppImage'), corrupted);
  const badHashResult = await verifyLocalReleaseDir({
    localDir: dir,
    channel: 'beta',
    expectedVersion: '0.3.16-beta.1',
  });
  assert.equal(badHashResult.ok, false);
  assert.ok(badHashResult.errors.some((e) => e.includes('sha512 mismatch')));

  // Draft assets JSON mode validates against remote asset inventory without local binaries.
  const assetsJsonPath = join(dir, 'assets.json');
  writeFileSync(
    assetsJsonPath,
    JSON.stringify({
      assets: [
        { name: 'EnsoCode-Setup-0.3.16-beta.1.exe', size: winBytes.length },
        { name: 'EnsoCode-0.3.16-beta.1-arm64-mac.zip', size: macBytes.length },
        { name: 'EnsoCode-0.3.16-beta.1.AppImage', size: linuxBytes.length },
      ],
    })
  );
  const draftResult = await verifyLocalReleaseDir({
    localDir: dir,
    channel: 'beta',
    expectedVersion: '0.3.16-beta.1',
    assetsJsonPath,
  });
  assert.equal(draftResult.ok, true);
  assert.ok(draftResult.artifacts.every((a) => a.method === 'assets-json' && a.ok));
});

test('YAML parser, Content-Range parser, and CLI arg parser handle edge cases', () => {
  assert.equal(parseContentRangeTotal('bytes 0-0/4294967296'), 4294967296);
  assert.equal(parseContentRangeTotal('bytes 0-0/*'), null);
  assert.equal(parseContentRangeTotal(null), null);

  const parsed = parseFeedYaml(
    `version: '0.3.15'
files:
  - url: "EnsoCode-0.3.15.dmg"
    sha512: abc123==
    size: 12345
    blockMapSize: 678
path: 'EnsoCode-0.3.15.dmg'
sha512: abc123==
`,
    'latest-mac.yml'
  );
  assert.equal(parsed.version, '0.3.15');
  assert.equal(parsed.files[0].blockMapSize, 678);

  assert.throws(
    () => parseFeedYaml('version: 0.3.15\nfiles:\n', 'bad.yml'),
    /missing declared files/
  );

  const args = parseCliArgs([
    '--local-dir',
    'assets',
    '--channel',
    'beta',
    '--expected-version',
    '0.3.16-beta.1',
    '--android-feed',
    'optional',
    '--concurrency',
    '2',
  ]);
  assert.equal(args.localDir, 'assets');
  assert.equal(args.channel, 'beta');
  assert.equal(args.expectedVersion, '0.3.16-beta.1');
  assert.equal(args.androidFeed, 'optional');
  assert.equal(args.concurrency, 2);
});

test('optional and required Android feed verification works in local and remote modes without breaking desktop invariants', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-release-android-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const winBytes = Buffer.from('win-installer');
  const macBytes = Buffer.from('mac-archive');
  const linuxBytes = Buffer.from('linux-appimage');
  const apkBytes = Buffer.from('signed-android-apk-bytes');
  const apkSha256 = createHash('sha256').update(apkBytes).digest('hex');

  writeFileSync(join(dir, 'EnsoCode-Setup-0.3.16.exe'), winBytes);
  writeFileSync(join(dir, 'EnsoCode-0.3.16-arm64-mac.zip'), macBytes);
  writeFileSync(join(dir, 'EnsoCode-0.3.16.AppImage'), linuxBytes);
  writeFileSync(join(dir, 'EnsoCode-0.3.16-android.apk'), apkBytes);

  writeFileSync(
    join(dir, 'latest.yml'),
    makeFeedYaml({
      version: '0.3.16',
      files: [
        { url: 'EnsoCode-Setup-0.3.16.exe', sha512: sha512Base64(winBytes), size: winBytes.length },
      ],
    })
  );
  writeFileSync(
    join(dir, 'latest-mac.yml'),
    makeFeedYaml({
      version: '0.3.16',
      files: [
        {
          url: 'EnsoCode-0.3.16-arm64-mac.zip',
          sha512: sha512Base64(macBytes),
          size: macBytes.length,
        },
      ],
    })
  );
  writeFileSync(
    join(dir, 'latest-linux.yml'),
    makeFeedYaml({
      version: '0.3.16',
      files: [
        {
          url: 'EnsoCode-0.3.16.AppImage',
          sha512: sha512Base64(linuxBytes),
          size: linuxBytes.length,
        },
      ],
    })
  );

  // Missing latest-android.json: optional skips cleanly, required fails hard.
  const optMissing = await verifyLocalReleaseDir({
    localDir: dir,
    channel: 'latest',
    expectedVersion: '0.3.16',
    androidFeed: 'optional',
  });
  assert.equal(optMissing.ok, true);
  assert.equal(optMissing.feeds.length, 3);

  const reqMissing = await verifyLocalReleaseDir({
    localDir: dir,
    channel: 'latest',
    expectedVersion: '0.3.16',
    androidFeed: 'required',
  });
  assert.equal(reqMissing.ok, false);
  assert.ok(reqMissing.errors.some((e) => e.includes('latest-android.json')));

  // Present latest-android.json: validates schema, version parity, byte size, and sha256.
  const validAndroidFeed = {
    versionCode: 3_169_999,
    versionName: '0.3.16',
    url: 'https://github.com/J3n5en/EnsoCode/releases/download/v0.3.16/EnsoCode-0.3.16-android.apk',
    sha256: apkSha256,
    size: apkBytes.length,
    channel: 'stable',
    releaseNotes: 'Release 0.3.16',
    publishedAt: '2026-04-15T10:00:00.000Z',
  };
  writeFileSync(join(dir, 'latest-android.json'), JSON.stringify(validAndroidFeed, null, 2));

  const localOk = await verifyLocalReleaseDir({
    localDir: dir,
    channel: 'latest',
    expectedVersion: '0.3.16',
    androidFeed: 'required',
  });
  assert.equal(localOk.ok, true);
  assert.equal(localOk.feeds.length, 4);
  const apkItem = localOk.artifacts.find((a) => a.feedName === 'latest-android.json');
  assert.ok(apkItem?.ok && apkItem.sha256Verified);

  // Corrupted APK with same byte length must fail sha256 check.
  writeFileSync(join(dir, 'EnsoCode-0.3.16-android.apk'), Buffer.from('Z'.repeat(apkBytes.length)));
  const badSha = await verifyLocalReleaseDir({
    localDir: dir,
    channel: 'latest',
    expectedVersion: '0.3.16',
    androidFeed: 'optional',
  });
  assert.equal(badSha.ok, false);
  assert.ok(badSha.errors.some((e) => e.includes('sha256 mismatch')));

  // Remote mode: 404 skips in optional mode, fails in required mode, and verifies HEAD + Range when present.
  const feeds = makeStandardFeeds('0.3.16');
  const remoteSizes = {
    'EnsoCode-Setup-0.3.16.exe': 1000,
    'EnsoCode-0.3.16-arm64-mac.zip': 2000,
    'EnsoCode-0.3.16-arm64.dmg': 2500,
    'EnsoCode-0.3.16-x64-mac.zip': 2100,
    'EnsoCode-0.3.16-x64.dmg': 2600,
    'EnsoCode-0.3.16.AppImage': 3000,
    'EnsoCode-0.3.16-android.apk': apkBytes.length,
  };
  const remoteBase = 'https://github.com/J3n5en/EnsoCode/releases/download/v0.3.16';

  const makeRemoteFetch = (includeAndroid) => async (url, init) => {
    const name = url.split('/').pop();
    if (init.method === 'GET' && !init.headers?.Range) {
      if (feeds[name]) return mockResponse({ status: 200, body: feeds[name] });
      if (includeAndroid && name === 'latest-android.json') {
        return mockResponse({ status: 200, body: JSON.stringify(validAndroidFeed) });
      }
      return mockResponse({ status: 404 });
    }
    if (init.method === 'HEAD' && remoteSizes[name] !== undefined) {
      return mockResponse({ status: 200, headers: { 'content-length': remoteSizes[name] } });
    }
    return mockResponse({ status: 404 });
  };

  const remoteOptAbsent = await verifyRemoteRelease({
    baseUrl: remoteBase,
    expectedVersion: '0.3.16',
    androidFeed: 'optional',
    fetchImpl: makeRemoteFetch(false),
  });
  assert.equal(remoteOptAbsent.ok, true);
  assert.equal(remoteOptAbsent.feeds.length, 3);

  const remoteReqAbsent = await verifyRemoteRelease({
    baseUrl: remoteBase,
    expectedVersion: '0.3.16',
    androidFeed: 'required',
    fetchImpl: makeRemoteFetch(false),
  });
  assert.equal(remoteReqAbsent.ok, false);
  assert.ok(remoteReqAbsent.errors.some((e) => e.includes('latest-android.json')));

  const remotePresent = await verifyRemoteRelease({
    baseUrl: remoteBase,
    expectedVersion: '0.3.16',
    androidFeed: 'required',
    fetchImpl: makeRemoteFetch(true),
  });
  assert.equal(remotePresent.ok, true);
  assert.equal(remotePresent.feeds.length, 4);
  assert.equal(remotePresent.artifacts.length, 7);

  // Draft assets JSON mode with Android feed (matching and mismatched sizes).
  const assetsJsonPath = join(dir, 'assets.json');
  writeFileSync(
    assetsJsonPath,
    JSON.stringify({
      assets: [
        { name: 'EnsoCode-Setup-0.3.16.exe', size: winBytes.length },
        { name: 'EnsoCode-0.3.16-arm64-mac.zip', size: macBytes.length },
        { name: 'EnsoCode-0.3.16.AppImage', size: linuxBytes.length },
        { name: 'EnsoCode-0.3.16-android.apk', size: apkBytes.length },
      ],
    })
  );
  const draftOk = await verifyLocalReleaseDir({
    localDir: dir,
    channel: 'latest',
    expectedVersion: '0.3.16',
    assetsJsonPath,
    androidFeed: 'required',
  });
  assert.equal(draftOk.ok, true);
  assert.equal(draftOk.feeds.length, 4);

  // Channel mismatch and version mismatch on Android feed must fail hard.
  writeFileSync(
    join(dir, 'latest-android.json'),
    JSON.stringify({ ...validAndroidFeed, channel: 'beta', versionName: '0.3.15' })
  );
  const badMeta = await verifyLocalReleaseDir({
    localDir: dir,
    channel: 'latest',
    expectedVersion: '0.3.16',
    assetsJsonPath,
    androidFeed: 'required',
  });
  assert.equal(badMeta.ok, false);
  assert.ok(badMeta.errors.some((e) => e.includes('channel "beta"')));
  assert.ok(badMeta.errors.some((e) => e.includes('version "0.3.15"')));
});
