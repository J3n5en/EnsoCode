#!/usr/bin/env node
// Pure zero-dependency Android release feed generator & validator.
// Produces and validates `latest-android.json` (stable) / `beta-android.json` (beta)
// and computes deterministic monotonic Android `versionCode` values from semver.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const MAX_VERSION_CODE = 2_100_000_000;
export const STABLE_BUILD_SLOT = 9999;
export const MAX_BETA_NUMBER = STABLE_BUILD_SLOT - 1;

export const ANDROID_FEED_FILENAMES = Object.freeze({
  stable: 'latest-android.json',
  beta: 'beta-android.json',
});

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const BETA_PRERELEASE_RE = /^beta\.([1-9]\d*)$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export function normalizeAndroidChannel(channel = 'stable') {
  if (channel === 'stable' || channel === 'latest') return 'stable';
  if (channel === 'beta') return 'beta';
  throw new Error(`Unknown Android channel "${channel}" (expected: stable, beta)`);
}

export function androidFeedFilename(channel = 'stable') {
  return ANDROID_FEED_FILENAMES[normalizeAndroidChannel(channel)];
}

export function normalizeVersionName(raw) {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid versionName: expected string, got ${typeof raw}`);
  }
  const trimmed = raw.trim().replace(/^v/, '');
  if (!trimmed || /\s/.test(trimmed)) {
    throw new Error(`Invalid versionName "${raw}"`);
  }
  return trimmed;
}

/**
 * Compute a deterministic, strictly monotonic Android `versionCode` from semver:
 *   major * 100_000_000 + minor * 1_000_000 + patch * 10_000 + slot
 * where:
 *   - beta `X.Y.Z-beta.N` uses slot = N (1..9998)
 *   - stable `X.Y.Z` uses slot = 9999
 *
 * This guarantees:
 *   0.3.15 (3_159_999) < 0.3.16-beta.1 (3_160_001) < 0.3.16-beta.9998 (3_169_998) < 0.3.16 (3_169_999)
 *
 * For non-beta prereleases (e.g. PR/dev builds), falls back to `runNumber` clamped into 1..9998.
 */
export function computeVersionCode(version, { runNumber } = {}) {
  const normalized = normalizeVersionName(version);
  const match = SEMVER_RE.exec(normalized);
  if (!match) {
    throw new Error(`Cannot compute versionCode from non-semver version "${version}"`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4];

  if (major > 20 || minor > 99 || patch > 99) {
    throw new RangeError(
      `Semver "${normalized}" exceeds versionCode encoding bounds (major<=20, minor<=99, patch<=99)`
    );
  }

  let slot;
  if (!prerelease) {
    slot = STABLE_BUILD_SLOT;
  } else {
    const betaMatch = BETA_PRERELEASE_RE.exec(prerelease);
    if (betaMatch) {
      const betaNum = Number(betaMatch[1]);
      if (!Number.isSafeInteger(betaNum) || betaNum < 1 || betaNum > MAX_BETA_NUMBER) {
        throw new RangeError(
          `Beta number ${betaNum} in "${normalized}" out of range (1..${MAX_BETA_NUMBER})`
        );
      }
      slot = betaNum;
    } else if (runNumber !== undefined && runNumber !== null && String(runNumber).trim() !== '') {
      const num = Number(runNumber);
      if (!Number.isSafeInteger(num) || num < 1) {
        throw new RangeError(`Invalid runNumber "${runNumber}" for prerelease "${normalized}"`);
      }
      slot = ((num - 1) % MAX_BETA_NUMBER) + 1;
    } else {
      throw new Error(
        `Unsupported prerelease "${prerelease}" in "${normalized}" (expected beta.<N> or pass runNumber)`
      );
    }
  }

  const code = major * 100_000_000 + minor * 1_000_000 + patch * 10_000 + slot;
  if (!Number.isSafeInteger(code) || code < 1 || code > MAX_VERSION_CODE) {
    throw new RangeError(
      `Computed versionCode ${code} out of Android bounds (1..${MAX_VERSION_CODE})`
    );
  }
  return code;
}

export function computeFileSha256Hex(filePath) {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', rejectPromise);
    stream.on('end', () => resolvePromise(hash.digest('hex')));
  });
}

function validateSafeFilename(name, fieldLabel) {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new Error(`${fieldLabel}: unsafe artifact filename "${name}"`);
  }
  return name;
}

/**
 * Extract the safe APK filename from an Android feed `url` (either an `https://` URL
 * or a plain relative filename). Rejects path traversal and non-HTTPS schemes.
 */
export function extractAndroidArtifactFilename(rawUrl, feedName = 'android-feed.json') {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error(`${feedName}: missing required "url" field`);
  }
  const trimmed = rawUrl.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`${feedName}: invalid url "${trimmed}"`);
    }
    if (parsed.protocol !== 'https:') {
      throw new Error(`${feedName}: url must use https:// scheme (got "${parsed.protocol}")`);
    }
    const rawSegments = parsed.pathname.split('/').filter(Boolean);
    if (!rawSegments.length || rawSegments.some((s) => s === '.' || s === '..')) {
      throw new Error(`${feedName}: unsafe url pathname "${parsed.pathname}"`);
    }
    const rawBase = rawSegments[rawSegments.length - 1];
    let decodedBase = rawBase;
    try {
      decodedBase = decodeURIComponent(rawBase);
    } catch {
      throw new Error(`${feedName}: malformed percent-encoding in url "${trimmed}"`);
    }
    validateSafeFilename(decodedBase, feedName);
    return decodedBase;
  }

  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    throw new Error(`${feedName}: malformed percent-encoding in url "${trimmed}"`);
  }
  validateSafeFilename(trimmed, feedName);
  validateSafeFilename(decoded, feedName);
  return decoded;
}

/**
 * Validate a parsed Android update feed object (`latest-android.json` / `beta-android.json`).
 * Requires VoiceKey-compatible core fields `{ versionCode, versionName, url, sha256, size }`;
 * optional extended fields `{ channel, releaseNotes, publishedAt }` are validated when present
 * (or required when `requireExtended: true`).
 */
export function validateAndroidFeed(
  feed,
  feedName = 'android-feed.json',
  { requireExtended = false } = {}
) {
  if (!feed || typeof feed !== 'object' || Array.isArray(feed)) {
    throw new Error(`${feedName}: feed must be a JSON object`);
  }

  if (typeof feed.versionName !== 'string' || !feed.versionName.trim()) {
    throw new Error(`${feedName}: missing required "versionName" field`);
  }
  const versionName = feed.versionName.trim();
  if (versionName.startsWith('v') || /\s/.test(versionName)) {
    throw new Error(`${feedName}: invalid "versionName" "${feed.versionName}"`);
  }

  const versionCode = feed.versionCode;
  if (
    typeof versionCode !== 'number' ||
    !Number.isSafeInteger(versionCode) ||
    versionCode < 1 ||
    versionCode > MAX_VERSION_CODE
  ) {
    throw new Error(`${feedName}: invalid "versionCode" (${String(versionCode)})`);
  }

  if (typeof feed.sha256 !== 'string' || !SHA256_HEX_RE.test(feed.sha256)) {
    throw new Error(`${feedName}: invalid "sha256" (expected 64-char lowercase hex)`);
  }

  if (typeof feed.size !== 'number' || !Number.isSafeInteger(feed.size) || feed.size <= 0) {
    throw new Error(
      `${feedName}: invalid "size" (${String(feed.size)}; expected positive integer)`
    );
  }

  extractAndroidArtifactFilename(feed.url, feedName);
  const url = feed.url.trim();

  const normalized = {
    versionCode,
    versionName,
    url,
    sha256: feed.sha256,
    size: feed.size,
  };

  if (feed.channel !== undefined || requireExtended) {
    if (feed.channel !== 'stable' && feed.channel !== 'beta') {
      throw new Error(
        `${feedName}: invalid "channel" "${String(feed.channel)}" (expected "stable" or "beta")`
      );
    }
    normalized.channel = feed.channel;
  }

  if (feed.releaseNotes !== undefined || requireExtended) {
    if (typeof feed.releaseNotes !== 'string') {
      throw new Error(`${feedName}: "releaseNotes" must be a string`);
    }
    normalized.releaseNotes = feed.releaseNotes;
  }

  if (feed.publishedAt !== undefined || requireExtended) {
    if (
      typeof feed.publishedAt !== 'string' ||
      !ISO_TIMESTAMP_RE.test(feed.publishedAt) ||
      Number.isNaN(Date.parse(feed.publishedAt))
    ) {
      throw new Error(
        `${feedName}: invalid "publishedAt" ISO-8601 timestamp "${String(feed.publishedAt)}"`
      );
    }
    normalized.publishedAt = feed.publishedAt;
  }

  return normalized;
}

export function parseAndroidFeedJson(text, feedName = 'android-feed.json', options = {}) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error(`${feedName}: feed is empty`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(
      `${feedName}: invalid JSON (${err instanceof Error ? err.message : String(err)})`
    );
  }
  return validateAndroidFeed(parsed, feedName, options);
}

export async function buildAndroidFeed({
  apkPath,
  versionName,
  versionCode,
  runNumber,
  channel = 'stable',
  url,
  repo,
  tag,
  releaseNotes = '',
  publishedAt = new Date().toISOString(),
}) {
  if (!apkPath) throw new Error('apkPath is required');
  const resolvedApk = path.resolve(apkPath);
  const fileStat = await stat(resolvedApk);
  if (!fileStat.isFile()) {
    throw new Error(`APK path is not a file: ${resolvedApk}`);
  }

  const normalizedVersion = normalizeVersionName(versionName);
  const normalizedChannel = normalizeAndroidChannel(channel);
  const resolvedVersionCode =
    versionCode !== undefined && versionCode !== null
      ? Number(versionCode)
      : computeVersionCode(normalizedVersion, { runNumber });
  const apkBasename = path.basename(resolvedApk);
  const sha256 = await computeFileSha256Hex(resolvedApk);

  let resolvedUrl = url;
  if (!resolvedUrl) {
    if (repo) {
      const resolvedTag = tag || `v${normalizedVersion}`;
      resolvedUrl = `https://github.com/${repo}/releases/download/${resolvedTag}/${encodeURIComponent(apkBasename)}`;
    } else {
      resolvedUrl = apkBasename;
    }
  }

  const feedName = androidFeedFilename(normalizedChannel);
  return validateAndroidFeed(
    {
      versionCode: resolvedVersionCode,
      versionName: normalizedVersion,
      url: resolvedUrl,
      sha256,
      size: fileStat.size,
      channel: normalizedChannel,
      releaseNotes: String(releaseNotes ?? ''),
      publishedAt,
    },
    feedName,
    { requireExtended: true }
  );
}

const USAGE = `Usage:
  node scripts/generate-android-feed.mjs version-code <version> [--run-number <n>]
  node scripts/generate-android-feed.mjs generate --apk <file> --version <ver> --channel <stable|beta> [--version-code <n>] [--run-number <n>] [--url <url> | --repo <owner/name> [--tag <tag>]] [--release-notes <text> | --release-notes-file <file>] [--published-at <iso>] [--out <file>]
  node scripts/generate-android-feed.mjs validate <file>`;

export function parseCliArgs(argv) {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    return { command: 'help' };
  }
  const command = argv[0];
  const rest = argv.slice(1);

  if (command === 'version-code') {
    let version;
    let runNumber;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--run-number') {
        if (i + 1 >= rest.length) throw new Error('Missing value for --run-number');
        runNumber = rest[++i];
      } else if (!arg.startsWith('-') && !version) {
        version = arg;
      } else {
        throw new Error(`Unknown argument: ${arg}`);
      }
    }
    if (!version) throw new Error(`version-code requires <version>\n${USAGE}`);
    return { command, version, runNumber };
  }

  if (command === 'validate') {
    if (rest.length !== 1 || rest[0].startsWith('-')) {
      throw new Error(`validate requires <file>\n${USAGE}`);
    }
    return { command, file: rest[0] };
  }

  if (command === 'generate') {
    const opts = {
      command,
      apkPath: undefined,
      versionName: undefined,
      versionCode: undefined,
      runNumber: undefined,
      channel: 'stable',
      url: undefined,
      repo: undefined,
      tag: undefined,
      releaseNotes: undefined,
      releaseNotesFile: undefined,
      publishedAt: undefined,
      outPath: undefined,
    };
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      const next = () => {
        if (i + 1 >= rest.length) throw new Error(`Missing value for ${arg}`);
        return rest[++i];
      };
      if (arg === '--apk') opts.apkPath = next();
      else if (arg === '--version') opts.versionName = next();
      else if (arg === '--version-code') opts.versionCode = Number(next());
      else if (arg === '--run-number') opts.runNumber = next();
      else if (arg === '--channel') opts.channel = next();
      else if (arg === '--url') opts.url = next();
      else if (arg === '--repo') opts.repo = next();
      else if (arg === '--tag') opts.tag = next();
      else if (arg === '--release-notes') opts.releaseNotes = next();
      else if (arg === '--release-notes-file') opts.releaseNotesFile = next();
      else if (arg === '--published-at') opts.publishedAt = next();
      else if (arg === '--out') opts.outPath = next();
      else throw new Error(`Unknown argument: ${arg}`);
    }
    if (!opts.apkPath) throw new Error(`generate requires --apk <file>\n${USAGE}`);
    if (!opts.versionName) throw new Error(`generate requires --version <ver>\n${USAGE}`);
    return opts;
  }

  throw new Error(`Unknown command "${command}"\n${USAGE}`);
}

export async function main(argv = process.argv.slice(2)) {
  const parsed = parseCliArgs(argv);
  if (parsed.command === 'help') {
    console.log(USAGE);
    return 0;
  }
  if (parsed.command === 'version-code') {
    console.log(String(computeVersionCode(parsed.version, { runNumber: parsed.runNumber })));
    return 0;
  }
  if (parsed.command === 'validate') {
    const content = await readFile(parsed.file, 'utf8');
    const feed = parseAndroidFeedJson(content, path.basename(parsed.file));
    console.log(
      `[android-feed] OK ${path.basename(parsed.file)} v${feed.versionName} (${feed.versionCode}, ${feed.channel}, ${feed.size}B)`
    );
    return 0;
  }
  if (parsed.command === 'generate') {
    let releaseNotes = parsed.releaseNotes ?? '';
    if (parsed.releaseNotesFile) {
      releaseNotes = (await readFile(parsed.releaseNotesFile, 'utf8')).trim();
    }
    const feed = await buildAndroidFeed({
      apkPath: parsed.apkPath,
      versionName: parsed.versionName,
      versionCode: parsed.versionCode,
      runNumber: parsed.runNumber,
      channel: parsed.channel,
      url: parsed.url,
      repo: parsed.repo,
      tag: parsed.tag,
      releaseNotes,
      publishedAt: parsed.publishedAt ?? new Date().toISOString(),
    });
    const json = `${JSON.stringify(feed, null, 2)}\n`;
    if (parsed.outPath) {
      await mkdir(path.dirname(path.resolve(parsed.outPath)), { recursive: true });
      await writeFile(parsed.outPath, json, 'utf8');
    } else {
      process.stdout.write(json);
    }
    return 0;
  }
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`[android-feed] ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
