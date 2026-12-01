import fs from 'node:fs';
import path from 'node:path';
import type { SanitizationReport, SanitizationViolation } from './types';

const ALLOWED_EMAIL_DOMAINS = new Set([
  'example.com',
  'example.org',
  'example.test',
  'synthetic.local',
]);

const ASSET_AT_SUFFIX_RE = /@[123]x\.(?:png|jpe?g|webp|svg|ico)$/i;

const RULES: readonly { name: string; regex: RegExp; filter?: (match: string) => boolean }[] = [
  { name: 'posix_user_path', regex: /\/(?:Users|home)\/[A-Za-z0-9._-]+/g },
  { name: 'windows_user_path', regex: /[A-Za-z]:\\{1,2}Users\\{1,2}[A-Za-z0-9._-]+/gi },
  { name: 'private_key_pem', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { name: 'openai_sk_token', regex: /\bsk-[A-Za-z0-9_-]{12,}/g },
  { name: 'github_token', regex: /\b(?:gh[opusr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g },
  { name: 'gitlab_token', regex: /\bglpat-[A-Za-z0-9_-]{16,}/g },
  { name: 'aws_access_key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'google_api_key', regex: /\bAIza[0-9A-Za-z_-]{30,}/g },
  { name: 'slack_token', regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { name: 'jwt_token', regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { name: 'bearer_token', regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g },
  {
    name: 'non_example_email',
    regex: /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g,
    filter: (match) => {
      if (ASSET_AT_SUFFIX_RE.test(match)) return false;
      const domain = match.split('@')[1]?.toLowerCase() ?? '';
      return !ALLOWED_EMAIL_DOMAINS.has(domain);
    },
  },
  {
    name: 'cn_phone_number',
    regex: /(?<![A-Za-z0-9_.-])(?:\+?86[\s-]?)?1[3-9]\d(?:[-\s]?\d{4}){2}(?![A-Za-z0-9_])/g,
  },
];

const TEXT_EXTENSIONS = new Set(['.json', '.md', '.txt', '.ts', '.mjs', '.js', '.yaml', '.yml']);

export function scanCommittedEvalDir(evalDir: string): SanitizationReport {
  const resolvedRoot = path.resolve(evalDir);
  const localDir = path.join(resolvedRoot, 'local');
  const violations: SanitizationViolation[] = [];
  let filesScanned = 0;

  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (full === localDir || full.startsWith(`${localDir}${path.sep}`)) continue;
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
      // Skip scanning the rule definition file itself so regex literals do not self-trigger
      if (path.resolve(full) === path.resolve(resolvedRoot, 'sanitize.ts')) continue;

      filesScanned += 1;
      const rel = path.relative(resolvedRoot, full).replace(/\\/g, '/');
      const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);

      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        for (const rule of RULES) {
          rule.regex.lastIndex = 0;
          let m = rule.regex.exec(line);
          while (m !== null) {
            const matched = m[0];
            if (!rule.filter || rule.filter(matched)) {
              violations.push({
                file: rel,
                line: idx + 1,
                rule: rule.name,
                sample: matched.slice(0, 48),
              });
            }
            m = rule.regex.exec(line);
          }
        }
      }
    }
  };

  walk(resolvedRoot);
  return {
    ok: violations.length === 0,
    filesScanned,
    violations,
  };
}
