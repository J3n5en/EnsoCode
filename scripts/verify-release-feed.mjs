#!/usr/bin/env node
// Release feed & artifact verifier for EnsoCode (`pnpm verify:release`).
// Supports pre-upload local checks (`--local-dir`, optional `--assets-json`) and
// post-publish remote URL checks (`--base-url`). Zero external dependencies so
// lightweight CI release jobs can run it directly via `node`.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  androidFeedFilename,
  computeFileSha256Hex,
  extractAndroidArtifactFilename,
  normalizeAndroidChannel,
  parseAndroidFeedJson,
} from './generate-android-feed.mjs';

export const DEFAULT_CONCURRENCY = 4;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const ANDROID_FEED_MODES = Object.freeze(['off', 'optional', 'required']);

export const CHANNEL_FEEDS = Object.freeze({
  latest: Object.freeze(['latest.yml', 'latest-mac.yml', 'latest-linux.yml']),
  beta: Object.freeze(['beta.yml', 'beta-mac.yml', 'beta-linux.yml']),
});

function validateAndroidFeedMode(mode) {
  if (!ANDROID_FEED_MODES.includes(mode)) {
    throw new Error(
      `Unknown --android-feed mode "${mode}" (expected: ${ANDROID_FEED_MODES.join(', ')})`
    );
  }
  return mode;
}

export function feedsForChannel(channel = 'latest') {
  const feeds = CHANNEL_FEEDS[channel];
  if (!feeds) {
    throw new Error(`Unknown release channel "${channel}" (expected: latest, beta)`);
  }
  return [...feeds];
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed
      .slice(1, -1)
      .replace(
        /\\(["\\nrt])/g,
        (_, ch) => ({ '"': '"', '\\': '\\', n: '\n', r: '\r', t: '\t' })[ch]
      );
  }
  const commentIndex = trimmed.search(/\s+#/);
  return (commentIndex >= 0 ? trimmed.slice(0, commentIndex) : trimmed).trim();
}

function parseKeyValue(content) {
  const match = /^([A-Za-z0-9_-]+)\s*:(?:\s*(.*))?$/.exec(content);
  if (!match) return null;
  return { key: match[1], rawValue: (match[2] ?? '').trim() };
}

function parseNonNegativeInt(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const num = Number(value.trim());
    return Number.isSafeInteger(num) ? num : null;
  }
  return null;
}

/**
 * Parse an electron-updater YAML feed (`latest*.yml` / `beta*.yml`).
 * Validates version, declared files, non-negative integer sizes, sha512 hashes,
 * duplicate URLs, and top-level path consistency.
 */
export function parseFeedYaml(text, feedName = 'feed.yml') {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error(`${feedName}: feed is empty`);
  }

  const lines = text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const top = {};
  const files = [];
  let inFiles = false;
  let currentFile = null;

  const consumeBlockScalar = (startIndex, baseIndent, style) => {
    const blockLines = [];
    let i = startIndex;
    let blockIndent = null;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        blockLines.push('');
        i++;
        continue;
      }
      const indent = line.length - line.trimStart().length;
      if (indent <= baseIndent) break;
      if (blockIndent === null) blockIndent = indent;
      blockLines.push(line.slice(Math.min(blockIndent, indent)));
      i++;
    }
    const joined = style.startsWith('>') ? blockLines.join(' ').trim() : blockLines.join('\n');
    return { value: style.endsWith('-') ? joined.replace(/\n+$/, '') : joined, nextIndex: i - 1 };
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      inFiles = false;
      currentFile = null;
      const kv = parseKeyValue(trimmed);
      if (!kv) {
        throw new Error(`${feedName}:${i + 1}: invalid top-level YAML line "${trimmed}"`);
      }
      if (kv.key === 'files') {
        inFiles = true;
        continue;
      }
      if (/^[|>][-+]?$/.test(kv.rawValue)) {
        const block = consumeBlockScalar(i + 1, indent, kv.rawValue);
        top[kv.key] = block.value;
        i = block.nextIndex;
      } else {
        top[kv.key] = unquoteYamlScalar(kv.rawValue);
      }
      continue;
    }

    if (!inFiles) continue;

    const listItemMatch = /^-\s*(.*)$/.exec(trimmed);
    if (listItemMatch) {
      currentFile = {};
      files.push(currentFile);
      const rest = listItemMatch[1].trim();
      if (!rest) continue;
      const kv = parseKeyValue(rest);
      if (!kv) {
        throw new Error(`${feedName}:${i + 1}: invalid files entry "${trimmed}"`);
      }
      if (/^[|>][-+]?$/.test(kv.rawValue)) {
        const block = consumeBlockScalar(i + 1, indent, kv.rawValue);
        currentFile[kv.key] = block.value;
        i = block.nextIndex;
      } else {
        currentFile[kv.key] = unquoteYamlScalar(kv.rawValue);
      }
      continue;
    }

    if (currentFile) {
      const kv = parseKeyValue(trimmed);
      if (!kv) {
        throw new Error(`${feedName}:${i + 1}: invalid file property "${trimmed}"`);
      }
      if (/^[|>][-+]?$/.test(kv.rawValue)) {
        const block = consumeBlockScalar(i + 1, indent, kv.rawValue);
        currentFile[kv.key] = block.value;
        i = block.nextIndex;
      } else {
        currentFile[kv.key] = unquoteYamlScalar(kv.rawValue);
      }
    }
  }

  const version = typeof top.version === 'string' ? top.version.trim() : '';
  if (!version) {
    throw new Error(`${feedName}: missing required "version" field`);
  }

  const rawEntries = files.length
    ? files
    : top.path
      ? [{ url: top.path, sha512: top.sha512, size: top.size }]
      : [];

  if (!rawEntries.length) {
    throw new Error(`${feedName}: missing declared files`);
  }

  const seenUrls = new Set();
  const parsedFiles = rawEntries.map((entry, idx) => {
    const url = typeof entry.url === 'string' ? entry.url.trim() : '';
    if (!url) {
      throw new Error(`${feedName}: files[${idx}] is missing "url"`);
    }
    if (seenUrls.has(url)) {
      throw new Error(`${feedName}: duplicate artifact url "${url}"`);
    }
    seenUrls.add(url);

    const size = parseNonNegativeInt(entry.size);
    if (size === null) {
      throw new Error(`${feedName}: files[${idx}] ("${url}") has invalid "size": ${entry.size}`);
    }

    const sha512 = typeof entry.sha512 === 'string' ? entry.sha512.trim() : '';
    if (!sha512) {
      throw new Error(`${feedName}: files[${idx}] ("${url}") is missing "sha512"`);
    }

    const parsed = { url, size, sha512 };
    if (entry.blockMapSize !== undefined) {
      const blockMapSize = parseNonNegativeInt(entry.blockMapSize);
      if (blockMapSize !== null) parsed.blockMapSize = blockMapSize;
    }
    return parsed;
  });

  if (top.path) {
    const topEntry = parsedFiles.find((f) => f.url === top.path);
    if (!topEntry) {
      throw new Error(`${feedName}: top-level path "${top.path}" is not listed in files`);
    }
    if (top.sha512 && topEntry.sha512 !== top.sha512) {
      throw new Error(`${feedName}: top-level sha512 does not match files entry for "${top.path}"`);
    }
  }

  return {
    feedName,
    version,
    path: top.path || undefined,
    sha512: top.sha512 || undefined,
    files: parsedFiles,
  };
}

/** Parse total byte length from an HTTP `Content-Range` header (e.g. `bytes 0-0/12345`). */
export function parseContentRangeTotal(headerValue) {
  if (typeof headerValue !== 'string') return null;
  const match = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(headerValue.trim());
  if (!match) return null;
  return parseNonNegativeInt(match[1]);
}

export async function mapWithConcurrency(items, limit, worker) {
  const maxWorkers = Math.max(1, Math.min(limit, items.length || 1));
  const results = new Array(items.length);
  let cursor = 0;

  async function runWorker() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: maxWorkers }, () => runWorker()));
  return results;
}

function checkVersionParity(manifests, expectedVersion, errors) {
  if (!manifests.length) return null;
  const baselineVersion = expectedVersion || manifests[0].version;
  for (const manifest of manifests) {
    if (manifest.version !== baselineVersion) {
      errors.push(
        expectedVersion
          ? `${manifest.feedName}: version "${manifest.version}" does not match expected "${expectedVersion}"`
          : `${manifest.feedName}: version mismatch ("${manifest.version}" vs "${manifests[0].feedName}" "${baselineVersion}")`
      );
    }
  }
  return baselineVersion;
}

function safeArtifactFilename(rawUrl, feedName) {
  const candidates = [rawUrl];
  try {
    const decoded = decodeURIComponent(rawUrl);
    if (decoded !== rawUrl) candidates.push(decoded);
  } catch {
    // Keep rawUrl if percent-encoding is malformed; validation below catches unsafe paths.
  }

  for (const name of candidates) {
    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
      throw new Error(`${feedName}: unsafe local artifact path "${rawUrl}"`);
    }
  }
  return candidates;
}

function computeFileSha512Base64(filePath) {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash('sha512');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', rejectPromise);
    stream.on('end', () => resolvePromise(hash.digest('base64')));
  });
}

async function loadAssetsJsonMap(assetsJsonPath) {
  const raw = JSON.parse(await readFile(assetsJsonPath, 'utf8'));
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.assets) ? raw.assets : null;
  if (!list) {
    throw new Error(`Invalid assets JSON at ${assetsJsonPath}: expected array or { assets: [] }`);
  }
  const map = new Map();
  for (const asset of list) {
    if (typeof asset?.name === 'string' && typeof asset?.size === 'number') {
      map.set(asset.name, asset.size);
    }
  }
  return map;
}

/**
 * Pre-upload verification: parse all required feeds in `localDir`, verify cross-platform
 * version parity, and verify every declared artifact exists with matching byte size
 * (plus SHA-512 when checking local files on disk, or size parity against `assetsJsonPath`).
 * When `androidFeed` is `'optional'` or `'required'`, also verifies `latest-android.json` /
 * `beta-android.json` and its APK (size + SHA-256 locally, or size in `assetsJsonPath`).
 */
export async function verifyLocalReleaseDir({
  localDir,
  channel = 'latest',
  feeds = feedsForChannel(channel),
  expectedVersion,
  assetsJsonPath,
  androidFeed = 'off',
  androidFeedFile,
}) {
  if (!localDir) throw new Error('localDir is required');
  if (!feeds.length) throw new Error('at least one feed file is required');
  validateAndroidFeedMode(androidFeed);

  const resolvedDir = path.resolve(localDir);
  const errors = [];
  const manifests = [];

  for (const feedName of feeds) {
    const feedPath = path.join(resolvedDir, feedName);
    let content;
    try {
      content = await readFile(feedPath, 'utf8');
    } catch (err) {
      errors.push(
        `Missing required feed "${feedName}" in ${resolvedDir}: ${err instanceof Error ? err.message : String(err)}`
      );
      continue;
    }
    try {
      manifests.push(parseFeedYaml(content, feedName));
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  let version = checkVersionParity(manifests, expectedVersion, errors);
  const assetsMap = assetsJsonPath ? await loadAssetsJsonMap(assetsJsonPath) : null;
  const artifacts = [];
  const feedsSummary = manifests.map((m) => ({
    feedName: m.feedName,
    version: m.version,
    artifactCount: m.files.length,
  }));

  for (const manifest of manifests) {
    for (const file of manifest.files) {
      let candidates;
      try {
        candidates = safeArtifactFilename(file.url, manifest.feedName);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push(message);
        artifacts.push({
          feedName: manifest.feedName,
          url: file.url,
          expectedSize: file.size,
          actualSize: null,
          method: assetsMap ? 'assets-json' : 'local',
          ok: false,
          error: message,
        });
        continue;
      }

      if (assetsMap) {
        const matchedName = candidates.find((name) => assetsMap.has(name));
        if (!matchedName) {
          const message = `${manifest.feedName}: artifact "${file.url}" missing from draft release assets`;
          errors.push(message);
          artifacts.push({
            feedName: manifest.feedName,
            url: file.url,
            expectedSize: file.size,
            actualSize: null,
            method: 'assets-json',
            ok: false,
            error: message,
          });
          continue;
        }
        const actualSize = assetsMap.get(matchedName);
        if (actualSize !== file.size) {
          const message = `${manifest.feedName}: artifact "${file.url}" size mismatch (expected ${file.size}, got ${actualSize})`;
          errors.push(message);
          artifacts.push({
            feedName: manifest.feedName,
            url: file.url,
            expectedSize: file.size,
            actualSize,
            method: 'assets-json',
            ok: false,
            error: message,
          });
          continue;
        }
        artifacts.push({
          feedName: manifest.feedName,
          url: file.url,
          expectedSize: file.size,
          actualSize,
          method: 'assets-json',
          ok: true,
        });
        continue;
      }

      let foundPath = null;
      let fileStat = null;
      for (const name of candidates) {
        const candidatePath = path.resolve(resolvedDir, name);
        if (path.dirname(candidatePath) !== resolvedDir) continue;
        try {
          const st = await stat(candidatePath);
          if (st.isFile()) {
            foundPath = candidatePath;
            fileStat = st;
            break;
          }
        } catch {
          // Try next candidate.
        }
      }

      if (!foundPath || !fileStat) {
        const message = `${manifest.feedName}: local artifact "${file.url}" not found in ${resolvedDir}`;
        errors.push(message);
        artifacts.push({
          feedName: manifest.feedName,
          url: file.url,
          expectedSize: file.size,
          actualSize: null,
          method: 'local',
          sha512Verified: false,
          ok: false,
          error: message,
        });
        continue;
      }

      if (fileStat.size !== file.size) {
        const message = `${manifest.feedName}: local artifact "${file.url}" size mismatch (expected ${file.size}, got ${fileStat.size})`;
        errors.push(message);
        artifacts.push({
          feedName: manifest.feedName,
          url: file.url,
          expectedSize: file.size,
          actualSize: fileStat.size,
          method: 'local',
          sha512Verified: false,
          ok: false,
          error: message,
        });
        continue;
      }

      const actualSha512 = await computeFileSha512Base64(foundPath);
      if (actualSha512 !== file.sha512) {
        const message = `${manifest.feedName}: local artifact "${file.url}" sha512 mismatch`;
        errors.push(message);
        artifacts.push({
          feedName: manifest.feedName,
          url: file.url,
          expectedSize: file.size,
          actualSize: fileStat.size,
          method: 'local',
          sha512Verified: false,
          ok: false,
          error: message,
        });
        continue;
      }

      artifacts.push({
        feedName: manifest.feedName,
        url: file.url,
        expectedSize: file.size,
        actualSize: fileStat.size,
        method: 'local',
        sha512Verified: true,
        ok: true,
      });
    }
  }

  if (androidFeed !== 'off') {
    const resolvedAndroidFeedFile = androidFeedFile ?? androidFeedFilename(channel);
    const androidFeedPath = path.join(resolvedDir, resolvedAndroidFeedFile);
    let rawAndroidContent = null;
    try {
      rawAndroidContent = await readFile(androidFeedPath, 'utf8');
    } catch (err) {
      const isMissing = err && typeof err === 'object' && err.code === 'ENOENT';
      if (!isMissing || androidFeed === 'required') {
        errors.push(
          `Missing required Android feed "${resolvedAndroidFeedFile}" in ${resolvedDir}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    if (rawAndroidContent !== null) {
      let androidManifest = null;
      try {
        androidManifest = parseAndroidFeedJson(rawAndroidContent, resolvedAndroidFeedFile);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }

      if (androidManifest) {
        const expectedAndroidChannel = normalizeAndroidChannel(channel);
        if (androidManifest.channel && androidManifest.channel !== expectedAndroidChannel) {
          errors.push(
            `${resolvedAndroidFeedFile}: channel "${androidManifest.channel}" does not match expected "${expectedAndroidChannel}"`
          );
        }
        const baselineVersion = expectedVersion || version;
        if (baselineVersion && androidManifest.versionName !== baselineVersion) {
          errors.push(
            expectedVersion
              ? `${resolvedAndroidFeedFile}: version "${androidManifest.versionName}" does not match expected "${expectedVersion}"`
              : `${resolvedAndroidFeedFile}: version mismatch ("${androidManifest.versionName}" vs "${baselineVersion}")`
          );
        }
        if (!version) version = androidManifest.versionName;

        feedsSummary.push({
          feedName: resolvedAndroidFeedFile,
          version: androidManifest.versionName,
          artifactCount: 1,
        });

        const apkName = extractAndroidArtifactFilename(
          androidManifest.url,
          resolvedAndroidFeedFile
        );
        const candidates = [apkName];
        const encodedName = encodeURIComponent(apkName);
        if (encodedName !== apkName) candidates.push(encodedName);

        if (assetsMap) {
          const matchedName = candidates.find((name) => assetsMap.has(name));
          if (!matchedName) {
            const message = `${resolvedAndroidFeedFile}: artifact "${apkName}" missing from draft release assets`;
            errors.push(message);
            artifacts.push({
              feedName: resolvedAndroidFeedFile,
              url: androidManifest.url,
              expectedSize: androidManifest.size,
              actualSize: null,
              method: 'assets-json',
              ok: false,
              error: message,
            });
          } else {
            const actualSize = assetsMap.get(matchedName);
            if (actualSize !== androidManifest.size) {
              const message = `${resolvedAndroidFeedFile}: artifact "${apkName}" size mismatch (expected ${androidManifest.size}, got ${actualSize})`;
              errors.push(message);
              artifacts.push({
                feedName: resolvedAndroidFeedFile,
                url: androidManifest.url,
                expectedSize: androidManifest.size,
                actualSize,
                method: 'assets-json',
                ok: false,
                error: message,
              });
            } else {
              artifacts.push({
                feedName: resolvedAndroidFeedFile,
                url: androidManifest.url,
                expectedSize: androidManifest.size,
                actualSize,
                method: 'assets-json',
                ok: true,
              });
            }
          }
        } else {
          let foundPath = null;
          let fileStat = null;
          for (const name of candidates) {
            const candidatePath = path.resolve(resolvedDir, name);
            if (path.dirname(candidatePath) !== resolvedDir) continue;
            try {
              const st = await stat(candidatePath);
              if (st.isFile()) {
                foundPath = candidatePath;
                fileStat = st;
                break;
              }
            } catch {
              // Try next candidate.
            }
          }

          if (!foundPath || !fileStat) {
            const message = `${resolvedAndroidFeedFile}: local artifact "${apkName}" not found in ${resolvedDir}`;
            errors.push(message);
            artifacts.push({
              feedName: resolvedAndroidFeedFile,
              url: androidManifest.url,
              expectedSize: androidManifest.size,
              actualSize: null,
              method: 'local',
              sha256Verified: false,
              ok: false,
              error: message,
            });
          } else if (fileStat.size !== androidManifest.size) {
            const message = `${resolvedAndroidFeedFile}: local artifact "${apkName}" size mismatch (expected ${androidManifest.size}, got ${fileStat.size})`;
            errors.push(message);
            artifacts.push({
              feedName: resolvedAndroidFeedFile,
              url: androidManifest.url,
              expectedSize: androidManifest.size,
              actualSize: fileStat.size,
              method: 'local',
              sha256Verified: false,
              ok: false,
              error: message,
            });
          } else {
            const actualSha256 = await computeFileSha256Hex(foundPath);
            if (actualSha256 !== androidManifest.sha256) {
              const message = `${resolvedAndroidFeedFile}: local artifact "${apkName}" sha256 mismatch`;
              errors.push(message);
              artifacts.push({
                feedName: resolvedAndroidFeedFile,
                url: androidManifest.url,
                expectedSize: androidManifest.size,
                actualSize: fileStat.size,
                method: 'local',
                sha256Verified: false,
                ok: false,
                error: message,
              });
            } else {
              artifacts.push({
                feedName: resolvedAndroidFeedFile,
                url: androidManifest.url,
                expectedSize: androidManifest.size,
                actualSize: fileStat.size,
                method: 'local',
                sha256Verified: true,
                ok: true,
              });
            }
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    mode: 'local',
    version,
    feeds: feedsSummary,
    artifacts,
    errors,
  };
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  try {
    return await fetchImpl(url, {
      ...init,
      redirect: 'follow',
      signal: controller.signal,
    });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(`timeout after ${timeoutMs}ms fetching ${url}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function drainBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {
    // Ignore body cancellation errors on closed streams.
  }
}

async function verifyRemoteArtifact({ fetchImpl, artifactUrl, expectedSize, feedName, timeoutMs }) {
  let headRes;
  try {
    headRes = await fetchWithTimeout(fetchImpl, artifactUrl, { method: 'HEAD' }, timeoutMs);
  } catch (err) {
    const message = `${feedName}: HEAD ${artifactUrl} failed: ${err instanceof Error ? err.message : String(err)}`;
    return {
      feedName,
      url: artifactUrl,
      expectedSize,
      actualSize: null,
      method: 'HEAD',
      ok: false,
      error: message,
    };
  }

  await drainBody(headRes);

  if (headRes.status !== 200) {
    const message = `${feedName}: HEAD ${artifactUrl} returned HTTP ${headRes.status} (expected 200)`;
    return {
      feedName,
      url: artifactUrl,
      expectedSize,
      actualSize: null,
      method: 'HEAD',
      ok: false,
      error: message,
    };
  }

  const contentLengthHeader = headRes.headers?.get?.('content-length');
  const headSize = parseNonNegativeInt(contentLengthHeader);
  if (headSize !== null) {
    if (headSize !== expectedSize) {
      const message = `${feedName}: ${artifactUrl} size mismatch via HEAD (expected ${expectedSize}, got ${headSize})`;
      return {
        feedName,
        url: artifactUrl,
        expectedSize,
        actualSize: headSize,
        method: 'HEAD',
        ok: false,
        error: message,
      };
    }
    return {
      feedName,
      url: artifactUrl,
      expectedSize,
      actualSize: headSize,
      method: 'HEAD',
      ok: true,
    };
  }

  // CDN omitted Content-Length on HEAD: fall back to a 1-byte Range GET and inspect Content-Range.
  let rangeRes;
  try {
    rangeRes = await fetchWithTimeout(
      fetchImpl,
      artifactUrl,
      { method: 'GET', headers: { Range: 'bytes=0-0' } },
      timeoutMs
    );
  } catch (err) {
    const message = `${feedName}: Range GET ${artifactUrl} failed: ${err instanceof Error ? err.message : String(err)}`;
    return {
      feedName,
      url: artifactUrl,
      expectedSize,
      actualSize: null,
      method: 'RANGE',
      ok: false,
      error: message,
    };
  }

  await drainBody(rangeRes);

  let rangeSize = null;
  if (rangeRes.status === 206) {
    rangeSize = parseContentRangeTotal(rangeRes.headers?.get?.('content-range'));
  } else if (rangeRes.status === 200) {
    rangeSize = parseNonNegativeInt(rangeRes.headers?.get?.('content-length'));
  } else {
    const message = `${feedName}: Range GET ${artifactUrl} returned HTTP ${rangeRes.status} (expected 206 or 200)`;
    return {
      feedName,
      url: artifactUrl,
      expectedSize,
      actualSize: null,
      method: 'RANGE',
      ok: false,
      error: message,
    };
  }

  if (rangeSize === null) {
    const message = `${feedName}: ${artifactUrl} omitted valid Content-Range / Content-Length on Range fallback`;
    return {
      feedName,
      url: artifactUrl,
      expectedSize,
      actualSize: null,
      method: 'RANGE',
      ok: false,
      error: message,
    };
  }

  if (rangeSize !== expectedSize) {
    const message = `${feedName}: ${artifactUrl} size mismatch via Range fallback (expected ${expectedSize}, got ${rangeSize})`;
    return {
      feedName,
      url: artifactUrl,
      expectedSize,
      actualSize: rangeSize,
      method: 'RANGE',
      ok: false,
      error: message,
    };
  }

  return {
    feedName,
    url: artifactUrl,
    expectedSize,
    actualSize: rangeSize,
    method: 'RANGE',
    ok: true,
  };
}

/**
 * Post-publish verification: fetch all required platform feeds from `baseUrl`,
 * verify cross-platform version parity, and verify every artifact URL returns
 * HTTP 200 with matching byte size via `HEAD` (falling back to `Range: bytes=0-0`
 * + `Content-Range` when a CDN omits `Content-Length`).
 */
export async function verifyRemoteRelease({
  baseUrl,
  channel = 'latest',
  feeds = feedsForChannel(channel),
  expectedVersion,
  fetchImpl = globalThis.fetch,
  concurrency = DEFAULT_CONCURRENCY,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  androidFeed = 'off',
  androidFeedFile,
}) {
  if (!baseUrl) throw new Error('baseUrl is required');
  if (!feeds.length) throw new Error('at least one feed file is required');
  if (typeof fetchImpl !== 'function') throw new Error('fetch implementation is required');
  validateAndroidFeedMode(androidFeed);

  const normalizedBase = `${baseUrl.replace(/\/+$/, '')}/`;
  const errors = [];
  const manifests = [];

  const feedResults = await mapWithConcurrency(feeds, concurrency, async (feedName) => {
    const feedUrl = new URL(feedName, normalizedBase).href;
    let res;
    try {
      res = await fetchWithTimeout(fetchImpl, feedUrl, { method: 'GET' }, timeoutMs);
    } catch (err) {
      return {
        error: `Failed to fetch feed "${feedName}" (${feedUrl}): ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (res.status !== 200) {
      await drainBody(res);
      return {
        error: `Missing required feed "${feedName}" (${feedUrl}): HTTP ${res.status}`,
      };
    }

    const body = await res.text();
    try {
      return { manifest: parseFeedYaml(body, feedName) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  for (const entry of feedResults) {
    if (entry.error) errors.push(entry.error);
    else if (entry.manifest) manifests.push(entry.manifest);
  }

  let version = checkVersionParity(manifests, expectedVersion, errors);
  const feedsSummary = manifests.map((m) => ({
    feedName: m.feedName,
    version: m.version,
    artifactCount: m.files.length,
  }));

  const tasks = manifests.flatMap((manifest) =>
    manifest.files.map((file) => ({
      feedName: manifest.feedName,
      artifactUrl: new URL(file.url, normalizedBase).href,
      expectedSize: file.size,
    }))
  );

  if (androidFeed !== 'off') {
    const resolvedAndroidFeedFile = androidFeedFile ?? androidFeedFilename(channel);
    const androidFeedUrl = new URL(resolvedAndroidFeedFile, normalizedBase).href;
    let res = null;
    try {
      res = await fetchWithTimeout(fetchImpl, androidFeedUrl, { method: 'GET' }, timeoutMs);
    } catch (err) {
      errors.push(
        `Failed to fetch Android feed "${resolvedAndroidFeedFile}" (${androidFeedUrl}): ${err instanceof Error ? err.message : String(err)}`
      );
    }

    if (res) {
      if (res.status === 404 && androidFeed === 'optional') {
        await drainBody(res);
      } else if (res.status !== 200) {
        await drainBody(res);
        errors.push(
          `Missing required Android feed "${resolvedAndroidFeedFile}" (${androidFeedUrl}): HTTP ${res.status}`
        );
      } else {
        const body = await res.text();
        let androidManifest = null;
        try {
          androidManifest = parseAndroidFeedJson(body, resolvedAndroidFeedFile);
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }

        if (androidManifest) {
          const expectedAndroidChannel = normalizeAndroidChannel(channel);
          if (androidManifest.channel && androidManifest.channel !== expectedAndroidChannel) {
            errors.push(
              `${resolvedAndroidFeedFile}: channel "${androidManifest.channel}" does not match expected "${expectedAndroidChannel}"`
            );
          }
          const baselineVersion = expectedVersion || version;
          if (baselineVersion && androidManifest.versionName !== baselineVersion) {
            errors.push(
              expectedVersion
                ? `${resolvedAndroidFeedFile}: version "${androidManifest.versionName}" does not match expected "${expectedVersion}"`
                : `${resolvedAndroidFeedFile}: version mismatch ("${androidManifest.versionName}" vs "${baselineVersion}")`
            );
          }
          if (!version) version = androidManifest.versionName;

          feedsSummary.push({
            feedName: resolvedAndroidFeedFile,
            version: androidManifest.versionName,
            artifactCount: 1,
          });
          tasks.push({
            feedName: resolvedAndroidFeedFile,
            artifactUrl: new URL(androidManifest.url, normalizedBase).href,
            expectedSize: androidManifest.size,
          });
        }
      }
    }
  }

  const artifacts = await mapWithConcurrency(tasks, concurrency, (task) =>
    verifyRemoteArtifact({
      fetchImpl,
      artifactUrl: task.artifactUrl,
      expectedSize: task.expectedSize,
      feedName: task.feedName,
      timeoutMs,
    })
  );

  for (const artifact of artifacts) {
    if (!artifact.ok && artifact.error) errors.push(artifact.error);
  }

  return {
    ok: errors.length === 0,
    mode: 'remote',
    version,
    feeds: feedsSummary,
    artifacts,
    errors,
  };
}

export function parseCliArgs(argv) {
  const opts = {
    localDir: undefined,
    baseUrl: undefined,
    channel: 'latest',
    feeds: undefined,
    expectedVersion: undefined,
    assetsJsonPath: undefined,
    androidFeed: 'off',
    androidFeedFile: undefined,
    concurrency: DEFAULT_CONCURRENCY,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    if (arg === '--json') {
      opts.json = true;
      continue;
    }
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '--local-dir') opts.localDir = next();
    else if (arg === '--base-url') opts.baseUrl = next();
    else if (arg === '--channel') opts.channel = next();
    else if (arg === '--feeds') {
      opts.feeds = next()
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--expected-version') opts.expectedVersion = next();
    else if (arg === '--assets-json') opts.assetsJsonPath = next();
    else if (arg === '--android-feed') opts.androidFeed = validateAndroidFeedMode(next());
    else if (arg === '--android-feed-file') opts.androidFeedFile = next();
    else if (arg === '--concurrency') {
      const n = parseNonNegativeInt(next());
      if (!n) throw new Error('--concurrency must be a positive integer');
      opts.concurrency = n;
    } else if (arg === '--timeout-ms') {
      const n = parseNonNegativeInt(next());
      if (!n) throw new Error('--timeout-ms must be a positive integer');
      opts.timeoutMs = n;
    } else if (!arg.startsWith('-') && !opts.baseUrl && !opts.localDir) {
      opts.baseUrl = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

export function formatReport(result) {
  const lines = [];
  const header = result.ok ? 'PASS' : 'FAIL';
  lines.push(
    `[verify-release] ${header} (${result.mode}) version=${result.version ?? 'unknown'} feeds=${result.feeds.length} artifacts=${result.artifacts.length}`
  );
  for (const feed of result.feeds) {
    lines.push(`  feed     ${feed.feedName} v${feed.version} (${feed.artifactCount} artifacts)`);
  }
  for (const item of result.artifacts) {
    const status = item.ok ? 'ok  ' : 'FAIL';
    const sizeText = item.actualSize !== null ? `${item.actualSize}B` : 'missing';
    const hashText = item.sha512Verified ? ' sha512=ok' : item.sha256Verified ? ' sha256=ok' : '';
    lines.push(`  ${status}     [${item.method}] ${item.url} (${sizeText}${hashText})`);
  }
  for (const error of result.errors) {
    lines.push(`  error    ${error}`);
  }
  return lines.join('\n');
}

const USAGE = `Usage:
  node scripts/verify-release-feed.mjs --local-dir <dir> [--channel latest|beta] [--expected-version <ver>] [--assets-json <file>] [--android-feed off|optional|required]
  node scripts/verify-release-feed.mjs --base-url <url> [--channel latest|beta] [--expected-version <ver>] [--android-feed off|optional|required] [--concurrency 4] [--timeout-ms 15000]`;

export async function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  if (Boolean(opts.localDir) === Boolean(opts.baseUrl)) {
    throw new Error(`Specify exactly one of --local-dir or --base-url.\n${USAGE}`);
  }

  const feeds = opts.feeds ?? feedsForChannel(opts.channel);
  const result = opts.localDir
    ? await verifyLocalReleaseDir({
        localDir: opts.localDir,
        channel: opts.channel,
        feeds,
        expectedVersion: opts.expectedVersion,
        assetsJsonPath: opts.assetsJsonPath,
        androidFeed: opts.androidFeed,
        androidFeedFile: opts.androidFeedFile,
      })
    : await verifyRemoteRelease({
        baseUrl: opts.baseUrl,
        channel: opts.channel,
        feeds,
        expectedVersion: opts.expectedVersion,
        concurrency: opts.concurrency,
        timeoutMs: opts.timeoutMs,
        androidFeed: opts.androidFeed,
        androidFeedFile: opts.androidFeedFile,
      });

  const output = opts.json ? JSON.stringify(result, null, 2) : formatReport(result);
  if (result.ok) {
    console.log(output);
    return 0;
  }
  console.error(output);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`[verify-release] ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
