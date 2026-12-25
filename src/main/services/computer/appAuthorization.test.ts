import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AppAuthorizer,
  type AppPromptAnswer,
  appIdentityKey,
  isSensitiveTarget,
  matchSensitiveTarget,
  normalizeAppIdentity,
  readAllowedApps,
  SensitiveTargetError,
} from './appAuthorization';

const textEdit = {
  bundleId: 'com.apple.TextEdit',
  name: 'TextEdit',
  path: '/System/Applications/TextEdit.app',
};

function tempFile(): string {
  return path.join(mkdtempSync(path.join(tmpdir(), 'enso-apps-')), 'apps.json');
}

function authorizer(file: string, answers: AppPromptAnswer[]) {
  const prompts: string[] = [];
  const auth = new AppAuthorizer({
    file,
    prompt: async (app) => {
      prompts.push(app.name);
      return answers.shift() ?? 'deny';
    },
    now: () => 1000,
  });
  return { auth, prompts };
}

describe('normalizeAppIdentity', () => {
  it('接受规范 .app 绝对路径与反向域名 bundle id', () => {
    expect(normalizeAppIdentity(textEdit)).toEqual(textEdit);
  });

  it('拒绝相对路径、.. 片段、非规范路径和脏 bundle id', () => {
    expect(normalizeAppIdentity({ ...textEdit, path: 'Applications/TextEdit.app' })).toBeNull();
    expect(normalizeAppIdentity({ ...textEdit, path: '/Applications/../tmp/x.app' })).toBeNull();
    expect(normalizeAppIdentity({ ...textEdit, path: '/Applications//TextEdit.app' })).toBeNull();
    expect(normalizeAppIdentity({ ...textEdit, bundleId: 'bad id;rm' })).toBeNull();
    expect(normalizeAppIdentity(null)).toBeNull();
    expect(normalizeAppIdentity('TextEdit')).toBeNull();
  });

  it('不在 .app 里的窗口程序以可执行文件路径作身份（不能因此跳过授权）', () => {
    const tool = { bundleId: '', name: 'python3', path: '/opt/homebrew/bin/python3' };
    expect(normalizeAppIdentity(tool)).toEqual(tool);
    expect(appIdentityKey(tool)).toBe('/opt/homebrew/bin/python3');
  });

  it('没有 bundle id 时允许空串，以路径作身份', () => {
    const bare = { bundleId: '', name: 'Tool', path: '/Applications/Tool.app' };
    expect(normalizeAppIdentity(bare)).toEqual(bare);
    expect(appIdentityKey(bare)).toBe('/Applications/Tool.app');
    expect(appIdentityKey(textEdit)).toBe('com.apple.TextEdit');
  });
});

describe('readAllowedApps', () => {
  it('文件不存在或损坏返回空表，脏条目丢弃', () => {
    const file = tempFile();
    expect(readAllowedApps(file)).toEqual([]);
    writeFileSync(file, '{oops');
    expect(readAllowedApps(file)).toEqual([]);
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        apps: [{ ...textEdit, grantedAt: 5 }, { bundleId: 'x y', path: 'rel', name: 1 }, 'junk'],
      })
    );
    expect(readAllowedApps(file)).toEqual([{ ...textEdit, grantedAt: 5 }]);
  });
});

describe('AppAuthorizer', () => {
  it('始终允许：写入名单，之后不再询问（跨 session）', async () => {
    const file = tempFile();
    const { auth, prompts } = authorizer(file, ['always']);
    await auth.authorize('s1', textEdit);
    await auth.authorize('s2', textEdit);
    expect(prompts).toEqual(['TextEdit']);
    expect(readAllowedApps(file)).toEqual([{ ...textEdit, grantedAt: 1000, lastUsedAt: 1000 }]);
  });

  it('名单只落身份元数据，不带 pid 等运行期字段', async () => {
    const file = tempFile();
    const { auth } = authorizer(file, ['always']);
    await auth.authorize('s1', { ...textEdit, pid: 42 } as typeof textEdit);
    expect(JSON.parse(readFileSync(file, 'utf8')).apps).toEqual([
      { ...textEdit, grantedAt: 1000, lastUsedAt: 1000 },
    ]);
  });

  it('仅本次：同 session 不再问，别的 session 再问，不落盘', async () => {
    const file = tempFile();
    const { auth, prompts } = authorizer(file, ['once', 'once']);
    await auth.authorize('s1', textEdit);
    await auth.authorize('s1', textEdit);
    await auth.authorize('s2', textEdit);
    expect(prompts).toEqual(['TextEdit', 'TextEdit']);
    expect(readAllowedApps(file)).toEqual([]);
  });

  it('拒绝：本 session 记住拒绝，直接报 app-denied 不重复弹窗', async () => {
    const { auth, prompts } = authorizer(tempFile(), ['deny']);
    await expect(auth.authorize('s1', textEdit)).rejects.toMatchObject({ code: 'app-denied' });
    await expect(auth.authorize('s1', textEdit)).rejects.toMatchObject({ code: 'app-denied' });
    expect(prompts).toEqual(['TextEdit']);
    auth.forgetSession('s1');
    await expect(auth.authorize('s1', textEdit)).rejects.toMatchObject({ code: 'app-denied' });
    expect(prompts).toEqual(['TextEdit', 'TextEdit']);
  });

  it('同 app 并发申请只弹一次窗', async () => {
    const { auth, prompts } = authorizer(tempFile(), ['once']);
    await Promise.all([auth.authorize('s1', textEdit), auth.authorize('s1', textEdit)]);
    expect(prompts).toEqual(['TextEdit']);
  });

  it('同 bundle id 换了路径（被替换的 app）重新询问', async () => {
    const file = tempFile();
    const { auth, prompts } = authorizer(file, ['always', 'deny']);
    await auth.authorize('s1', textEdit);
    await expect(
      auth.authorize('s1', { ...textEdit, path: '/Users/x/Downloads/TextEdit.app' })
    ).rejects.toMatchObject({ code: 'app-denied' });
    expect(prompts).toHaveLength(2);
  });

  it('撤销后再次询问；名单可列出', async () => {
    const file = tempFile();
    const { auth, prompts } = authorizer(file, ['always', 'once']);
    await auth.authorize('s1', textEdit);
    expect(auth.list().map((app) => app.bundleId)).toEqual(['com.apple.TextEdit']);
    expect(auth.revoke('com.apple.TextEdit')).toBe(true);
    expect(auth.revoke('com.apple.TextEdit')).toBe(false);
    expect(JSON.parse(readFileSync(file, 'utf8')).apps).toEqual([]);
    await auth.authorize('s2', textEdit);
    expect(prompts).toHaveLength(2);
  });

  it('撤销也清掉各 session 的「仅本次」授权', async () => {
    const { auth, prompts } = authorizer(tempFile(), ['once', 'deny']);
    await auth.authorize('s1', textEdit);
    auth.revoke('com.apple.TextEdit');
    await expect(auth.authorize('s1', textEdit)).rejects.toMatchObject({ code: 'app-denied' });
    expect(prompts).toHaveLength(2);
  });

  it('超时未答或 run 中止：报 app-prompt-dismissed，不记为拒绝，下次仍询问', async () => {
    const seen: AbortSignal[] = [];
    let calls = 0;
    const auth = new AppAuthorizer({
      file: tempFile(),
      promptTimeoutMs: 20,
      prompt: (_app, signal) => {
        seen.push(signal);
        calls += 1;
        if (calls > 1) return Promise.resolve('once');
        return new Promise((resolve) =>
          signal.addEventListener('abort', () => resolve('deny'), { once: true })
        );
      },
    });
    await expect(auth.authorize('s1', textEdit)).rejects.toMatchObject({
      code: 'app-prompt-dismissed',
    });
    expect(seen[0]?.aborted).toBe(true);
    await expect(auth.authorize('s1', textEdit)).resolves.toBeUndefined();
    expect(calls).toBe(2);
  });

  it('调用方中止时关闭提示', async () => {
    const controller = new AbortController();
    const auth = new AppAuthorizer({
      file: tempFile(),
      prompt: (_app, signal) =>
        new Promise((resolve) =>
          signal.addEventListener('abort', () => resolve('dismissed'), { once: true })
        ),
    });
    const pending = auth.authorize('s1', textEdit, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'app-prompt-dismissed' });
  });

  it('始终允许但名单写盘失败：本次 session 仍放行，不让动作失败', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'enso-apps-'));
    const blocker = path.join(dir, 'not-a-dir');
    writeFileSync(blocker, 'x');
    const { auth, prompts } = authorizer(path.join(blocker, 'apps.json'), ['always']);
    await expect(auth.authorize('s1', textEdit)).resolves.toBeUndefined();
    await expect(auth.authorize('s1', textEdit)).resolves.toBeUndefined();
    expect(prompts).toEqual(['TextEdit']);
  });

  it('提示框异常按拒绝处理', async () => {
    const auth = new AppAuthorizer({
      file: tempFile(),
      prompt: async () => {
        throw new Error('no ui');
      },
    });
    await expect(auth.authorize('s1', textEdit)).rejects.toMatchObject({ code: 'app-denied' });
  });

  it('允许所有应用：不询问、不落名单，且覆盖本 session 的拒绝；关掉后恢复询问', async () => {
    const file = tempFile();
    let allowAll = false;
    const prompts: string[] = [];
    const auth = new AppAuthorizer({
      file,
      allowAll: () => allowAll,
      prompt: async (app) => {
        prompts.push(app.name);
        return 'deny';
      },
    });
    await expect(auth.authorize('s1', textEdit)).rejects.toMatchObject({ code: 'app-denied' });
    allowAll = true;
    await expect(auth.authorize('s1', textEdit)).resolves.toBeUndefined();
    await expect(auth.authorize('s2', textEdit)).resolves.toBeUndefined();
    expect(prompts).toEqual(['TextEdit']);
    expect(readAllowedApps(file)).toEqual([]);
    allowAll = false;
    await expect(auth.authorize('s2', textEdit)).rejects.toMatchObject({ code: 'app-denied' });
    expect(prompts).toEqual(['TextEdit', 'TextEdit']);
  });
});

describe('敏感目标不可绕过黑名单', () => {
  const sensitiveTargets = [
    {
      label: 'macOS System Settings',
      app: {
        bundleId: 'com.apple.systempreferences',
        name: 'System Settings',
        path: '/System/Applications/System Settings.app',
      },
      category: 'system-security',
    },
    {
      label: 'macOS SecurityAgent',
      app: {
        bundleId: 'com.apple.SecurityAgent',
        name: 'SecurityAgent',
        path: '/System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle/Contents/MacOS/SecurityAgent',
      },
      category: 'system-security',
    },
    {
      label: 'macOS Keychain Access',
      app: {
        bundleId: 'com.apple.keychainaccess',
        name: 'Keychain Access',
        path: '/System/Applications/Utilities/Keychain Access.app',
      },
      category: 'credential-store',
    },
    {
      label: 'macOS Passwords',
      app: {
        bundleId: 'com.apple.Passwords',
        name: 'Passwords',
        path: '/System/Applications/Passwords.app',
      },
      category: 'credential-store',
    },
    {
      label: 'macOS coreauthd / LocalAuthentication',
      app: {
        bundleId: 'com.apple.CoreAuthUI',
        name: 'CoreAuthUI',
        path: '/System/Library/Frameworks/LocalAuthentication.framework/Support/CoreAuthUI.app',
      },
      category: 'system-security',
    },
    {
      label: 'macOS coreauthd binary without bundleId',
      app: {
        bundleId: '',
        name: 'coreauthd',
        path: '/System/Library/Frameworks/LocalAuthentication.framework/Support/coreauthd',
      },
      category: 'system-security',
    },
    {
      label: 'macOS TCC daemon',
      app: {
        bundleId: '',
        name: 'tccd',
        path: '/System/Library/PrivateFrameworks/TCC.framework/Support/tccd',
      },
      category: 'system-security',
    },
    {
      label: '1Password (macOS)',
      app: {
        bundleId: 'com.1password.1password',
        name: '1Password',
        path: '/Applications/1Password.app',
      },
      category: 'password-manager',
    },
    {
      label: 'Bitwarden',
      app: {
        bundleId: 'com.bitwarden.desktop',
        name: 'Bitwarden',
        path: '/Applications/Bitwarden.app',
      },
      category: 'password-manager',
    },
    {
      label: 'KeePassXC',
      app: {
        bundleId: 'org.keepassxc.keepassxc',
        name: 'KeePassXC',
        path: '/Applications/KeePassXC.app',
      },
      category: 'password-manager',
    },
    {
      label: 'Dashlane',
      app: {
        bundleId: 'com.dashlane.Dashlane',
        name: 'Dashlane',
        path: '/Applications/Dashlane.app',
      },
      category: 'password-manager',
    },
    {
      label: 'LastPass',
      app: {
        bundleId: 'com.lastpass.LastPass',
        name: 'LastPass',
        path: '/Applications/LastPass.app',
      },
      category: 'password-manager',
    },
    {
      label: 'Enpass',
      app: {
        bundleId: 'in.sinew.Enpass-Desktop',
        name: 'Enpass',
        path: '/Applications/Enpass.app',
      },
      category: 'password-manager',
    },
    {
      label: 'Proton Pass',
      app: {
        bundleId: 'me.proton.pass.electron',
        name: 'Proton Pass',
        path: '/Applications/Proton Pass.app',
      },
      category: 'password-manager',
    },
    {
      label: 'NordPass',
      app: {
        bundleId: 'com.nordpass.macos',
        name: 'NordPass',
        path: '/Applications/NordPass.app',
      },
      category: 'password-manager',
    },
    {
      label: 'Windows UAC consent.exe',
      app: {
        bundleId: '',
        name: 'User Account Control',
        path: 'C:\\Windows\\System32\\consent.exe',
      },
      category: 'system-security',
    },
    {
      label: 'Windows CredentialUIBroker',
      app: {
        bundleId: '',
        name: 'Windows Security',
        path: 'C:\\Windows\\System32\\CredentialUIBroker.exe',
      },
      category: 'system-security',
    },
    {
      label: 'Windows Credential Manager',
      app: {
        bundleId: '',
        name: 'Credential Manager',
        path: 'C:\\Windows\\System32\\credwiz.exe',
      },
      category: 'credential-store',
    },
    {
      label: 'Windows 1Password.exe',
      app: {
        bundleId: '',
        name: '1Password',
        path: 'C:\\Users\\user\\AppData\\Local\\1Password\\app\\8\\1Password.exe',
      },
      category: 'password-manager',
    },
  ] as const;

  it.each(sensitiveTargets)(
    'allowAll=true 时仍拒绝 $label，且不弹窗、返回结构化拒绝信息',
    async ({ app, category }) => {
      const file = tempFile();
      const prompts: string[] = [];
      const auth = new AppAuthorizer({
        file,
        allowAll: () => true,
        prompt: async (target) => {
          prompts.push(target.name);
          return 'always';
        },
      });
      await expect(auth.authorize('s1', app)).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(SensitiveTargetError);
        const blocked = error as SensitiveTargetError;
        expect(blocked.code).toBe('app-blocked');
        expect(blocked.retry).toBe('never');
        expect(blocked.category).toBe(category);
        expect(blocked.message).toMatch(/security-protected/i);
        expect(blocked.message).toMatch(/allowAll/i);
        return true;
      });
      expect(prompts).toEqual([]);
      expect(isSensitiveTarget(app)).toBe(true);
      expect(matchSensitiveTarget(app)?.category).toBe(category);
    }
  );

  it('即使手动写入 allowed-apps.json 也无法绕过敏感目标黑名单', async () => {
    const file = tempFile();
    const keychain = {
      bundleId: 'com.apple.keychainaccess',
      name: 'Keychain Access',
      path: '/System/Applications/Utilities/Keychain Access.app',
    };
    writeFileSync(
      file,
      JSON.stringify({ version: 1, apps: [{ ...keychain, grantedAt: 1000 }] }),
      'utf8'
    );
    const auth = new AppAuthorizer({
      file,
      allowAll: () => true,
      prompt: async () => 'always',
    });
    await expect(auth.authorize('s1', keychain)).rejects.toMatchObject({
      code: 'app-blocked',
      retry: 'never',
      category: 'credential-store',
    });
  });

  it('普通应用在 allowAll=true 与正常授权下均不受黑名单影响', async () => {
    const normalApps = [
      textEdit,
      { bundleId: 'com.apple.Safari', name: 'Safari', path: '/Applications/Safari.app' },
      { bundleId: 'com.apple.Notes', name: 'Notes', path: '/System/Applications/Notes.app' },
      {
        bundleId: 'com.microsoft.VSCode',
        name: 'Visual Studio Code',
        path: '/Applications/Visual Studio Code.app',
      },
      { bundleId: '', name: 'notepad', path: 'C:\\Windows\\System32\\notepad.exe' },
    ];
    const auth = new AppAuthorizer({
      file: tempFile(),
      allowAll: () => true,
      prompt: async () => 'deny',
    });
    for (const app of normalApps) {
      expect(isSensitiveTarget(app)).toBe(false);
      await expect(auth.authorize('s1', app)).resolves.toBeUndefined();
    }
  });
});
