import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ComputerError } from '@shared/computer/errors';
import type { ComputerAllowedApp, ComputerAppIdentity } from '@shared/computer/types';

/** dismissed：提示被关闭（run 中止或超时未答），不记为拒绝 */
export type AppPromptAnswer = 'once' | 'always' | 'deny' | 'dismissed';

/** 等待用户回答的上限：须小于 worker 侧超出 run 预算的余量（30s） */
export const APP_PROMPT_TIMEOUT_MS = 25_000;

const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/u;
const LAST_USED_WRITE_INTERVAL_MS = 60_000;

export type SensitiveTargetCategory = 'system-security' | 'credential-store' | 'password-manager';

export interface SensitiveTargetDenial {
  category: SensitiveTargetCategory;
  rule: string;
  reason: string;
}

interface SensitiveTargetRule extends SensitiveTargetDenial {
  bundleIds?: readonly string[];
  bundleIdPrefixes?: readonly string[];
  executables?: readonly string[];
  executablePrefixes?: readonly string[];
  pathSegments?: readonly string[];
  names?: readonly string[];
  namePrefixes?: readonly string[];
}

/**
 * 不可绕过的敏感目标黑名单：即使开启 allowAll 或写入了名单文件也必须拒绝。
 * 覆盖 macOS SecurityAgent、Keychain Access、Passwords、coreauthd/TCC 代理、
 * 主流密码管理器，以及 Windows 对应组件（凭据管理器、UAC/consent、安全中心与密码管理器）。
 * macOS 系统设置不在此列：按普通 app 授权；其中弹出的密码 / Touch ID 框由上述代理与 protectedSetting 拦下。
 */
const SENSITIVE_TARGET_RULES: readonly SensitiveTargetRule[] = [
  {
    category: 'system-security',
    rule: 'macos-security-agent',
    reason: 'macOS SecurityAgent authentication dialog is security-protected',
    bundleIds: [
      'com.apple.securityagent',
      'com.apple.security.authorizationhost',
      'com.apple.security.authtrampoline',
      'com.apple.ctkahp',
    ],
    executables: ['securityagent', 'authorizationhost', 'authtrampoline'],
    pathSegments: ['/securityagent.app'],
    names: ['securityagent', 'authorizationhost'],
  },
  {
    category: 'system-security',
    rule: 'macos-coreauth-tcc',
    reason: 'macOS LocalAuthentication / coreauthd / TCC agent is security-protected',
    bundleIds: ['com.apple.coreauthui', 'com.apple.localauthentication.uiagent', 'com.apple.tccd'],
    bundleIdPrefixes: ['com.apple.localauthentication.'],
    executables: ['coreauthd', 'coreauthui', 'tccd', 'localauthenticationuiagent'],
    pathSegments: ['/localauthentication.framework/', '/coreauthui.app', '/tcc.framework/'],
    names: ['coreauthd', 'coreauthui', 'tccd'],
  },
  {
    category: 'credential-store',
    rule: 'macos-keychain-access',
    reason: 'macOS Keychain Access is a security-protected credential store',
    bundleIds: ['com.apple.keychainaccess'],
    executables: ['keychain access', 'keychainaccess'],
    names: ['keychain access', '钥匙串访问'],
  },
  {
    category: 'credential-store',
    rule: 'macos-passwords',
    reason: 'macOS Passwords is a security-protected credential store',
    bundleIds: ['com.apple.passwords'],
    executables: ['passwords'],
    names: ['passwords', '密码'],
  },
  {
    category: 'system-security',
    rule: 'windows-uac-security',
    reason: 'Windows UAC / Security authentication UI is security-protected',
    executables: ['consent', 'credentialuibroker', 'sechealthui', 'logonui', 'winlogon', 'lsass'],
    names: [
      'user account control',
      '用户账户控制',
      '用户帐户控制',
      'windows security',
      'windows 安全中心',
    ],
  },
  {
    category: 'credential-store',
    rule: 'windows-credential-manager',
    reason: 'Windows Credential Manager is a security-protected credential store',
    executables: ['credwiz', 'vaultcmd'],
    names: ['credential manager', 'windows credential manager', '凭据管理器'],
  },
  {
    category: 'password-manager',
    rule: 'password-manager-1password',
    reason: '1Password is a security-protected password manager',
    bundleIds: ['com.1password'],
    bundleIdPrefixes: ['com.1password.', 'com.agilebits.onepassword'],
    executablePrefixes: ['1password'],
    namePrefixes: ['1password'],
  },
  {
    category: 'password-manager',
    rule: 'password-manager-bitwarden',
    reason: 'Bitwarden is a security-protected password manager',
    bundleIds: ['com.bitwarden'],
    bundleIdPrefixes: ['com.bitwarden.'],
    executables: ['bitwarden'],
    names: ['bitwarden'],
  },
  {
    category: 'password-manager',
    rule: 'password-manager-keepassxc',
    reason: 'KeePassXC / KeePass is a security-protected password manager',
    bundleIds: ['org.keepassxc.keepassxc', 'org.keepassx.keepassx'],
    bundleIdPrefixes: ['org.keepassxc.', 'org.keepassx.'],
    executables: ['keepassxc', 'keepass', 'keepass2', 'keepassx'],
    names: ['keepassxc', 'keepass', 'keepassx'],
  },
  {
    category: 'password-manager',
    rule: 'password-manager-dashlane',
    reason: 'Dashlane is a security-protected password manager',
    bundleIds: ['com.dashlane'],
    bundleIdPrefixes: ['com.dashlane.'],
    executables: ['dashlane'],
    names: ['dashlane'],
  },
  {
    category: 'password-manager',
    rule: 'password-manager-lastpass',
    reason: 'LastPass is a security-protected password manager',
    bundleIds: ['com.lastpass'],
    bundleIdPrefixes: ['com.lastpass.'],
    executables: ['lastpass'],
    names: ['lastpass'],
  },
  {
    category: 'password-manager',
    rule: 'password-manager-enpass',
    reason: 'Enpass is a security-protected password manager',
    bundleIds: ['in.sinew.enpass'],
    bundleIdPrefixes: ['in.sinew.enpass'],
    executables: ['enpass'],
    names: ['enpass'],
  },
  {
    category: 'password-manager',
    rule: 'password-manager-proton-pass',
    reason: 'Proton Pass is a security-protected password manager',
    bundleIds: ['me.proton.pass', 'ch.protonmail.pass'],
    bundleIdPrefixes: ['me.proton.pass.', 'ch.protonmail.pass.'],
    executables: ['proton pass', 'protonpass'],
    names: ['proton pass', 'protonpass'],
  },
  {
    category: 'password-manager',
    rule: 'password-manager-nordpass',
    reason: 'NordPass is a security-protected password manager',
    bundleIds: ['com.nordpass'],
    bundleIdPrefixes: ['com.nordpass.'],
    executables: ['nordpass'],
    names: ['nordpass'],
  },
];

function extractExecutableBase(rawPath: string): string {
  if (!rawPath) return '';
  const segments = rawPath.split(/[\\/]/u).filter(Boolean);
  const last = segments.at(-1) ?? '';
  return last
    .replace(/\.(?:app|exe)$/iu, '')
    .trim()
    .toLowerCase();
}

export function matchSensitiveTarget(
  app: Pick<ComputerAppIdentity, 'bundleId' | 'name' | 'path'>
): SensitiveTargetDenial | null {
  const bundleId = app.bundleId.trim().toLowerCase();
  const name = app.name.trim().toLowerCase();
  const normalizedPath = app.path.trim().replaceAll('\\', '/').toLowerCase();
  const executable = extractExecutableBase(app.path);

  for (const rule of SENSITIVE_TARGET_RULES) {
    const matched =
      (bundleId !== '' &&
        (rule.bundleIds?.includes(bundleId) ||
          rule.bundleIdPrefixes?.some((prefix) => bundleId.startsWith(prefix)))) ||
      (executable !== '' &&
        (rule.executables?.includes(executable) ||
          rule.executablePrefixes?.some((prefix) => executable.startsWith(prefix)))) ||
      (normalizedPath !== '' &&
        rule.pathSegments?.some((segment) => normalizedPath.includes(segment))) ||
      (name !== '' &&
        (rule.names?.includes(name) ||
          rule.namePrefixes?.some((prefix) => name.startsWith(prefix))));
    if (matched) {
      return { category: rule.category, rule: rule.rule, reason: rule.reason };
    }
  }
  return null;
}

export function isSensitiveTarget(
  app: Pick<ComputerAppIdentity, 'bundleId' | 'name' | 'path'>
): boolean {
  return matchSensitiveTarget(app) !== null;
}

export class SensitiveTargetError extends ComputerError {
  readonly category: SensitiveTargetCategory;
  readonly rule: string;
  readonly target: ComputerAppIdentity;

  constructor(app: ComputerAppIdentity, denial: SensitiveTargetDenial) {
    super(
      'app-blocked',
      `Blocked computer control of ${app.name}: ${denial.reason} [${denial.category}/${denial.rule}]. Security-protected targets cannot be automated even when allowAll is enabled.`,
      'never'
    );
    this.name = 'SensitiveTargetError';
    this.category = denial.category;
    this.rule = denial.rule;
    this.target = { bundleId: app.bundleId, name: app.name, path: app.path };
  }
}

/** 窗口外壳进程：凭据管理器、Windows 安全中心等开在它们的窗口里，只能看标题认 */
const WINDOWS_HOST_APPS = new Set([
  'explorer',
  'control',
  'applicationframehost',
  'systemsettings',
]);

/** 没有 app 身份的后端（Windows）能给出的窗口归属；app 是进程文件名，读不到为空 */
export interface WindowOwner {
  app: string;
  title: string;
}

/**
 * 按进程名与外壳标题拦敏感目标。同时按可执行文件名匹配：CredentialUIBroker 这类系统进程只在那张表里。
 * 外壳标题只认 Windows 系统组件：资源管理器的标题是文件夹名，叫 Passwords / Bitwarden 的文件夹不是密码管理器。
 */
export function assertWindowOwnerAllowed({ app, title }: WindowOwner): void {
  let blocked = matchSensitiveTarget({ bundleId: '', name: app, path: app });
  if (!blocked && (app === '' || WINDOWS_HOST_APPS.has(app.trim().toLowerCase()))) {
    const name = title.trim().toLowerCase();
    blocked =
      SENSITIVE_TARGET_RULES.find(
        (rule) => rule.rule.startsWith('windows-') && rule.names?.includes(name)
      ) ?? null;
  }
  if (blocked)
    throw new SensitiveTargetError({ bundleId: '', name: app || title, path: '' }, blocked);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 规范 app 身份：绝对且已规范化的路径（`.app` 包，或不在包里的窗口程序的可执行文件），
 * 无 `..` 片段；bundle id 可为空（以路径作身份）。
 */
export function normalizeAppIdentity(raw: unknown): ComputerAppIdentity | null {
  if (!isRecord(raw)) return null;
  const { bundleId, name, path: appPath } = raw;
  if (typeof bundleId !== 'string' || typeof name !== 'string' || typeof appPath !== 'string') {
    return null;
  }
  if (bundleId !== '' && !BUNDLE_ID.test(bundleId)) return null;
  if (!path.isAbsolute(appPath) || appPath.split('/').includes('..')) return null;
  if (path.normalize(appPath) !== appPath || appPath.length > 4096) return null;
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 200) return null;
  return { bundleId, name: trimmed, path: appPath };
}

export function appIdentityKey(app: Pick<ComputerAppIdentity, 'bundleId' | 'path'>): string {
  return app.bundleId || app.path;
}

function normalizeAllowed(raw: unknown): ComputerAllowedApp | null {
  const identity = normalizeAppIdentity(raw);
  if (!identity || !isRecord(raw)) return null;
  const grantedAt = raw.grantedAt;
  if (typeof grantedAt !== 'number' || !Number.isFinite(grantedAt)) return null;
  const lastUsedAt = raw.lastUsedAt;
  return {
    ...identity,
    grantedAt,
    ...(typeof lastUsedAt === 'number' && Number.isFinite(lastUsedAt) ? { lastUsedAt } : {}),
  };
}

/** 不存在或损坏返回空表；脏条目丢弃 */
export function readAllowedApps(file: string): ComputerAllowedApp[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(parsed) || !Array.isArray(parsed.apps)) return [];
    return parsed.apps.flatMap((item) => {
      const app = normalizeAllowed(item);
      return app ? [app] : [];
    });
  } catch {
    return [];
  }
}

function writeAllowedApps(file: string, apps: ComputerAllowedApp[]): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, apps }, null, 2), 'utf8');
  renameSync(tmp, file);
}

function deniedError(app: ComputerAppIdentity): ComputerError {
  return new ComputerError(
    'app-denied',
    `The user has not allowed computer control of ${app.name}. Do not retry; ask the user, or use another app.`
  );
}

/**
 * 按 app 授权：名单（始终允许）落盘只存元数据；「仅本次」与拒绝只在 session 内存里。
 * 名单命中要求 bundle id 与规范路径同时一致，被替换到别处的同名 app 重新询问。
 */
export class AppAuthorizer {
  private readonly sessionGrants = new Map<string, Set<string>>();
  private readonly sessionDenials = new Map<string, Set<string>>();
  private readonly prompts = new Map<string, Promise<AppPromptAnswer>>();

  constructor(
    private readonly deps: {
      /** 名单文件；函数形式用于 Electron userData 就绪后再求值 */
      file: string | (() => string);
      prompt: (
        app: ComputerAppIdentity,
        signal: AbortSignal,
        sessionId: string
      ) => Promise<AppPromptAnswer>;
      promptTimeoutMs?: number;
      now?: () => number;
      /** 用户开启「允许所有应用」：直接放行，不询问也不落名单 */
      allowAll?: () => boolean;
    }
  ) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private file(): string {
    return typeof this.deps.file === 'function' ? this.deps.file() : this.deps.file;
  }

  list(): ComputerAllowedApp[] {
    return readAllowedApps(this.file());
  }

  private allowed(app: ComputerAppIdentity): ComputerAllowedApp | undefined {
    const key = appIdentityKey(app);
    return this.list().find((entry) => appIdentityKey(entry) === key && entry.path === app.path);
  }

  private touch(app: ComputerAllowedApp): void {
    const now = this.now();
    if (app.lastUsedAt !== undefined && now - app.lastUsedAt < LAST_USED_WRITE_INTERVAL_MS) return;
    const apps = this.list().map((entry) =>
      appIdentityKey(entry) === appIdentityKey(app) && entry.path === app.path
        ? { ...entry, lastUsedAt: now }
        : entry
    );
    try {
      writeAllowedApps(this.file(), apps);
    } catch {
      // 只是使用时间，写失败不阻断授权
    }
  }

  async authorize(
    sessionId: string,
    app: ComputerAppIdentity,
    signal: AbortSignal = new AbortController().signal
  ): Promise<void> {
    const blocked = matchSensitiveTarget(app);
    if (blocked) throw new SensitiveTargetError(app, blocked);
    if (this.deps.allowAll?.()) return;
    const key = appIdentityKey(app);
    const listed = this.allowed(app);
    if (listed) {
      this.touch(listed);
      return;
    }
    if (this.sessionGrants.get(sessionId)?.has(`${key}\n${app.path}`)) return;
    if (this.sessionDenials.get(sessionId)?.has(`${key}\n${app.path}`)) throw deniedError(app);
    const promptKey = `${sessionId}\n${key}\n${app.path}`;
    let pending = this.prompts.get(promptKey);
    if (!pending) {
      const promptSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(this.deps.promptTimeoutMs ?? APP_PROMPT_TIMEOUT_MS),
      ]);
      pending = this.deps
        .prompt(app, promptSignal, sessionId)
        .then((answer) => (promptSignal.aborted ? 'dismissed' : answer))
        .catch(() => (promptSignal.aborted ? ('dismissed' as const) : ('deny' as const)));
      this.prompts.set(promptKey, pending);
      void pending.finally(() => this.prompts.delete(promptKey));
    }
    const answer = await pending;
    const grantKey = `${key}\n${app.path}`;
    if (answer === 'dismissed') {
      throw new ComputerError(
        'app-prompt-dismissed',
        `The user did not answer whether to allow computer control of ${app.name}. Ask the user to allow it, then retry.`
      );
    }
    if (answer === 'deny') {
      const denials = this.sessionDenials.get(sessionId) ?? new Set<string>();
      this.sessionDenials.set(sessionId, denials);
      denials.add(grantKey);
      throw deniedError(app);
    }
    if (answer === 'always' && !this.allowed(app)) {
      try {
        const now = this.now();
        const apps = this.list().filter(
          (entry) => !(appIdentityKey(entry) === key && entry.path === app.path)
        );
        // 只落元数据：调用方传入的可能是带 pid 等运行期字段的对象
        apps.push({
          bundleId: app.bundleId,
          name: app.name,
          path: app.path,
          grantedAt: now,
          lastUsedAt: now,
        });
        writeAllowedApps(this.file(), apps);
        return;
      } catch {
        // 名单写不进去时退回本次 session 授权：用户已经同意了，不该让动作失败
      }
    } else if (answer === 'always') {
      return;
    }
    const grants = this.sessionGrants.get(sessionId) ?? new Set<string>();
    this.sessionGrants.set(sessionId, grants);
    grants.add(grantKey);
  }

  /** 按 bundle id（无 bundle id 的 app 用路径）撤销；同时清掉各 session 的「仅本次」授权 */
  revoke(key: string): boolean {
    const apps = this.list();
    const kept = apps.filter((entry) => appIdentityKey(entry) !== key);
    for (const grants of this.sessionGrants.values()) {
      for (const grant of [...grants]) {
        if (grant.split('\n')[0] === key) grants.delete(grant);
      }
    }
    if (kept.length === apps.length) return false;
    writeAllowedApps(this.file(), kept);
    return true;
  }

  forgetSession(sessionId: string): void {
    this.sessionGrants.delete(sessionId);
    this.sessionDenials.delete(sessionId);
  }
}
