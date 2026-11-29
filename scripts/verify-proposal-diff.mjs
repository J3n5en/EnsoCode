#!/usr/bin/env node
// 秘书同名更新卡（skill_propose / tool_propose）的改动 diff：远程 /desk 完整模式，桌面宽屏与手机窄屏各拍一组。
//   node scripts/verify-proposal-diff.mjs [--keep]
// 先 pnpm build:server。截图：/tmp/proposal-diff-*.png。全程隔离 ENSO_DATA_DIR + fake provider，3 分钟硬超时。

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const KEEP = process.argv.includes('--keep');
const OUT = mkdtempSync(path.join(os.tmpdir(), 'enso-proposal-diff-'));
const USER_DATA = path.join(OUT, 'userData');
const PROJ = path.join(OUT, 'proj');
mkdirSync(USER_DATA, { recursive: true });
mkdirSync(PROJ, { recursive: true });

const HARD_TIMEOUT_MS = 180_000;
const children = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(line) {
  console.log(line);
}

function shutdown(code) {
  for (const child of children) {
    try {
      child.kill('SIGTERM');
    } catch {}
  }
  if (!KEEP) rmSync(OUT, { recursive: true, force: true });
  process.exit(code);
}

const hardTimeout = setTimeout(() => {
  console.error('hard timeout');
  shutdown(1);
}, HARD_TIMEOUT_MS);
hardTimeout.unref();

async function waitFor(fn, { timeout = 30_000, interval = 300, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(interval);
  }
  throw new Error(
    `timeout waiting for ${label}${last instanceof Error ? `: ${last.message}` : last ? `: ${JSON.stringify(last).slice(0, 400)}` : ''}`
  );
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

class Cdp {
  static async open(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error(`ws open failed ${wsUrl}`));
    });
    return new Cdp(ws);
  }

  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      const done = message.id && this.pending.get(message.id);
      if (!done) return;
      this.pending.delete(message.id);
      done(message);
    };
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`cdp ${method} timeout`));
      }, 30_000);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        if (message.error) reject(new Error(`${method}: ${message.error.message}`));
        else resolve(message.result);
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ?? JSON.stringify(result.exceptionDetails)
      );
    }
    return result.result?.value;
  }

  async shot(file) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(file, Buffer.from(data, 'base64'));
    return file;
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

const HEADLESS_SHELL = path.join(
  os.homedir(),
  'Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell'
);

async function launchBrowser() {
  if (!existsSync(HEADLESS_SHELL)) throw new Error(`missing chromium ${HEADLESS_SHELL}`);
  const debugPort = await freePort();
  const userDir = path.join(OUT, 'chrome');
  mkdirSync(userDir, { recursive: true });
  const logFd = openSync(path.join(OUT, 'chromium.log'), 'a');
  const child = spawn(
    HEADLESS_SHELL,
    [
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDir}`,
      '--window-size=1440,900',
      '--force-device-scale-factor=1',
      '--disable-features=Animation',
      '--no-first-run',
      'about:blank',
    ],
    { stdio: ['ignore', logFd, logFd] }
  );
  children.push(child);
  const pageTarget = await waitFor(
    async () => {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      return list.find((t) => t.type === 'page');
    },
    { label: 'chromium page target' }
  );
  const cdp = await Cdp.open(pageTarget.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  // 配对页只在手机宽度下出输入框，先按手机宽度配对，拍桌面图前再切宽屏
  await setViewport(cdp, VIEWPORTS.phone);
  // 关动画：截图里不能拍到过渡中间帧
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  return cdp;
}

const VIEWPORTS = {
  desktop: { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false },
  phone: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
};

async function setViewport(cdp, viewport) {
  await cdp.send('Emulation.setDeviceMetricsOverride', viewport);
}

const FRAME_DOC = `(() => {
  const settings = document.querySelector('iframe.settings');
  if (settings?.contentDocument) return settings.contentDocument;
  const main = document.querySelector('iframe.main');
  if (main?.contentDocument) return main.contentDocument;
  return document;
})()`;

async function frame(cdp, source) {
  return cdp.eval(`(async () => {
    const doc = ${FRAME_DOC};
    const view = doc.defaultView;
    if (!view) return { error: 'no view' };
    try {
      return await (async () => {
        ${source}
      })();
    } catch (error) {
      return { error: String(error && error.stack ? error.stack : error) };
    }
  })()`);
}

async function nav(cdp, url) {
  await cdp.send('Page.navigate', { url });
}

function prepareProject() {
  writeFileSync(path.join(PROJ, 'README.md'), 'desk proposal target\n');
  const git = (args) => {
    const result = spawnSync('git', args, { cwd: PROJ, encoding: 'utf8' });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(' ')} ${result.status} ${result.stderr}`);
    }
  };
  git(['init', '-q']);
  git(['add', '-A']);
  git(['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init']);
}

function writeSettings(fakePort) {
  const projectId = randomUUID();
  const state = {
    providers: [
      {
        id: 'pv-A',
        name: 'Provider A',
        api: 'anthropic-messages',
        apiKey: 'sk-fake-A',
        baseUrl: `http://127.0.0.1:${fakePort}`,
        enabled: true,
        models: [{ id: 'fake-model-1' }],
      },
    ],
    defaultModel: { providerId: 'pv-A', modelId: 'fake-model-1' },
    onboarded: true,
    language: 'zh',
    secretaryEnabled: true,
    theme: 'system',
    projects: [{ id: projectId, name: 'desk-proposal', path: PROJ }],
  };
  writeFileSync(
    path.join(USER_DATA, 'settings.json'),
    JSON.stringify({ 'enso-settings': { state, version: 18 } })
  );
  return projectId;
}

const SKILL_V1 = {
  name: 'deploy-check',
  description: '发布前跑一遍检查',
  body: '# 发布前检查\n\n1. 跑 pnpm test\n2. 看 CI 是否全绿\n3. 打 tag 并推送',
};
const SKILL_V2 = {
  name: 'deploy-check',
  description: '发布前跑一遍检查，并核对版本号',
  body:
    '# 发布前检查\n\n1. 跑 pnpm typecheck && pnpm test\n2. 看 CI 是否全绿\n' +
    '3. 核对 package.json 的 version 与 CHANGELOG 顶部条目一致；这一行故意写得很长，用来确认窄屏上长行会换行而不是把卡片撑破\n' +
    '4. 打 tag 并推送',
};
const SKILL_NEW = {
  name: 'weekly-report',
  description: '每周五整理周报草稿',
  body: '# 周报\n\n- 本周合并的 PR\n- 下周计划',
};
const TOOL_V1 = {
  name: 'csv-sum',
  description: '把 CSV 某一列求和',
  runtime: 'python',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' }, column: { type: 'string' } },
    required: ['path', 'column'],
  },
  readOnly: true,
  code:
    'import csv, json, sys\n\nargs = json.load(sys.stdin)\ntotal = 0\n' +
    'with open(args["path"]) as f:\n    for row in csv.DictReader(f):\n' +
    '        total += float(row[args["column"]])\nprint(json.dumps({"total": total}))',
};
const TOOL_V2 = {
  ...TOOL_V1,
  description: '把 CSV 某一列求和，空值可跳过',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      column: { type: 'string' },
      skipEmpty: { type: 'boolean' },
    },
    required: ['path', 'column'],
  },
  code:
    'import csv, json, sys\n\nargs = json.load(sys.stdin)\ntotal = 0\n' +
    'with open(args["path"]) as f:\n    for row in csv.DictReader(f):\n' +
    '        cell = row[args["column"]].strip()\n' +
    '        if not cell and args.get("skipEmpty"):\n            continue\n' +
    '        total += float(cell)\nprint(json.dumps({"total": total}))',
};

const directive = (kind, name, input) => `[[${kind}:${name} ${JSON.stringify(input)}]]`;

async function proposals(cdp, secretaryId) {
  return frame(
    cdp,
    `
    const state = await view.electronAPI.secretary.getState(${JSON.stringify(secretaryId)});
    return Object.values(state.proposals ?? {}).map((p) => ({
      id: p.id, kind: p.kind, status: p.status, name: p.draft?.name ?? null, update: !!p.previous,
    }));
  `
  );
}

async function prompt(cdp, conversationId, text) {
  const result = await frame(
    cdp,
    `return await view.electronAPI.agent.prompt(${JSON.stringify(conversationId)}, ${JSON.stringify(text)}, undefined, ${JSON.stringify(randomUUID())});`
  );
  if (!result?.ok) throw new Error(`prompt failed ${JSON.stringify(result)}`);
}

/** 打开秘书会话，等三张卡都画出来、两张更新卡的 diff 都加载完，再关掉过渡动画 */
async function openCards(cdp, conversationId) {
  await waitFor(
    async () => {
      const found = await frame(
        cdp,
        `
        const row = doc.querySelector('[data-enso="session-row"][data-conversation=${JSON.stringify(conversationId)}]');
        if (!doc.querySelector('[data-enso="secretary-proposal"]')) row?.click();
        if (!doc.getElementById('no-motion')) {
          const style = doc.createElement('style');
          style.id = 'no-motion';
          style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important}';
          doc.head.appendChild(style);
        }
        const cards = [...doc.querySelectorAll('[data-enso="secretary-proposal"]')];
        const diffs = [...doc.querySelectorAll('[data-enso="secretary-proposal-diff"]')];
        const loaded = diffs.filter((d) => d.querySelector('diffs-container') && !/加载 diff/.test(d.textContent ?? ''));
        return cards.length >= 3 && loaded.length >= 2 ? { cards: cards.length, diffs: loaded.length } : null;
      `
      );
      return found?.cards ? found : null;
    },
    { timeout: 30_000, label: 'cards with loaded diffs' }
  );
  await sleep(600);
}

/** 把某张卡滚到视口顶部附近，并量出有没有横向撑破 */
async function focusCard(cdp, kind, name) {
  return frame(
    cdp,
    `
    const card = [...doc.querySelectorAll('[data-enso="secretary-proposal"][data-kind=${JSON.stringify(kind)}]')]
      .find((el) => (el.textContent ?? '').includes(${JSON.stringify(name)}) && el.querySelector('[data-enso="secretary-proposal-diff"]'));
    if (!card) return { missing: true };
    // 时间线是自己的滚动容器（还会跟随到底部），找到真正在滚的祖先，先发 wheel 让它松开跟底
    let scroller = card.parentElement;
    while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 4 && /auto|scroll/.test(view.getComputedStyle(scroller).overflowY))) {
      scroller = scroller.parentElement;
    }
    if (scroller) {
      scroller.dispatchEvent(new view.WheelEvent('wheel', { deltaY: -400, bubbles: true }));
      const top = card.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      scroller.scrollTop += top - 12;
      scroller.dispatchEvent(new view.Event('scroll'));
    }
    await new Promise((r) => setTimeout(r, 300));
    const rect = card.getBoundingClientRect();
    const diffRect = card.querySelector('[data-enso="secretary-proposal-diff"]').getBoundingClientRect();
    return {
      viewport: view.innerWidth,
      cardLeft: Math.round(rect.left),
      cardRight: Math.round(rect.right),
      diffRight: Math.round(diffRect.right),
      pageOverflow: doc.scrollingElement.scrollWidth - doc.scrollingElement.clientWidth,
      scrollerOverflow: scroller ? scroller.scrollWidth - scroller.clientWidth : null,
      cardTop: Math.round(rect.top),
      text: (card.innerText ?? '').replace(/\\s+/g, ' ').slice(0, 140),
    };
  `
  );
}

async function main() {
  log(`out ${OUT}`);
  prepareProject();
  const fakePort = await freePort();
  writeSettings(fakePort);

  const fakeLog = openSync(path.join(OUT, 'fake.log'), 'a');
  children.push(
    spawn(process.execPath, [path.join(ROOT, 'scripts/fake-provider-issue-27.mjs')], {
      env: { ...process.env, FAKE_PROVIDER_PORT: String(fakePort) },
      stdio: ['ignore', fakeLog, fakeLog],
      cwd: ROOT,
    })
  );
  await waitFor(
    async () => {
      try {
        return (await fetch(`http://127.0.0.1:${fakePort}/__requests`)).ok;
      } catch {
        return false;
      }
    },
    { label: 'fake provider', timeout: 15_000 }
  );

  const webPort = await freePort();
  const serverLog = openSync(path.join(OUT, 'server.log'), 'a');
  const serverEnv = {
    ...process.env,
    ENSO_VERIFY: '1',
    ENSO_PACKAGED: '0',
    ENSO_DATA_DIR: USER_DATA,
  };
  delete serverEnv.ELECTRON_RUN_AS_NODE;
  children.push(
    spawn(
      process.execPath,
      [
        path.join(ROOT, 'out/server/index.js'),
        'start',
        '--web-host',
        '127.0.0.1',
        '--web-port',
        String(webPort),
      ],
      { env: serverEnv, stdio: ['ignore', serverLog, serverLog], cwd: ROOT }
    )
  );
  await waitFor(
    async () => {
      try {
        await fetch(`http://127.0.0.1:${webPort}/`);
        return true;
      } catch {
        return false;
      }
    },
    { timeout: 30_000, label: 'enso-server web' }
  );
  log(`enso-server 127.0.0.1:${webPort} data ${USER_DATA}`);

  const invite = await new Promise((resolve, reject) => {
    const pair = spawn(process.execPath, [path.join(ROOT, 'out/server/index.js'), 'pair'], {
      env: serverEnv,
      cwd: ROOT,
    });
    children.push(pair);
    let buf = '';
    const timer = setTimeout(() => reject(new Error('pair invite timeout')), 20_000);
    pair.stdout.on('data', (chunk) => {
      buf += chunk;
      const match = buf.match(/enso-pair:\/\/\S+|https?:\/\/[^\s#]+#\S+/);
      if (match) {
        clearTimeout(timer);
        resolve(match[0].replace(/[)\].,，。]+$/, ''));
      }
    });
    pair.on('error', reject);
  });

  const cdp = await launchBrowser();
  const webOrigin = `http://127.0.0.1:${webPort}`;
  await nav(cdp, `${webOrigin}/?mode=phone`);
  await waitFor(async () => cdp.eval('document.readyState === "complete"'), { label: 'index' });
  await cdp.eval(`localStorage.setItem('enso-phone-ui-mode', 'desk'); true`);
  await nav(cdp, `${webOrigin}/?mode=phone`);
  await waitFor(async () => cdp.eval(`!!document.querySelector('input')`), {
    timeout: 20_000,
    label: 'pair screen input',
  });
  await cdp.eval(`(() => {
    const input = document.querySelector('input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(invite)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    [...document.querySelectorAll('button')].find((b) => /配对/.test(b.textContent ?? '') && b.offsetParent !== null)?.click();
    return true;
  })()`);
  await waitFor(async () => !!(await cdp.eval('localStorage.getItem("enso-phone-devices")')), {
    timeout: 30_000,
    label: 'pairing done',
  });
  const bootDesk = async () => {
    await cdp.eval(`localStorage.setItem('enso-phone-ui-mode', 'desk'); true`);
    await nav(cdp, `${webOrigin}/`);
    await nav(cdp, `${webOrigin}/`);
    await waitFor(async () => (await cdp.eval('location.pathname')).startsWith('/desk'), {
      timeout: 15_000,
      label: 'redirect to /desk',
    });
    await waitFor(
      async () =>
        cdp.eval(`(() => {
          const doc = document.querySelector('iframe.main')?.contentDocument;
          return !!(doc && doc.defaultView?.electronAPI?.secretary && doc.defaultView?.electronAPI?.agent);
        })()`),
      { timeout: 20_000, label: 'remote renderer boot' }
    );
  };
  await setViewport(cdp, VIEWPORTS.desktop);
  await bootDesk();
  log('desk ready');

  const created = await frame(
    cdp,
    `
    const created = await view.electronAPI.secretary.create();
    if (!created.ok) return created;
    const saved = await view.electronAPI.secretary.saveProfile({
      name: '秘书', avatar: { color: '#6366f1' }, visibleProjectIds: 'all', maxRunningDispatches: 3,
      patrolEnabled: true, replyLanguage: 'ui', style: 'concise', notify: 'off', addressAs: null, dailyBriefAt: null,
    }, created.secretaryId);
    return { created, savedOk: saved.ok };
  `
  );
  if (!created?.created?.ok || !created.savedOk)
    throw new Error(`secretary ${JSON.stringify(created)}`);
  const secretaryId = created.created.secretaryId;
  const authority = await waitFor(
    async () => {
      const found = await frame(
        cdp,
        `
        const auth = await view.electronAPI.sourceAuthority.read();
        const p = auth.projects.find((p) => p.projectId === ${JSON.stringify(created.created.projectId)} && p.state === 'active');
        return p ? { projectId: p.projectId, cwd: p.canonicalPath } : null;
      `
      );
      return found?.projectId ? found : null;
    },
    { timeout: 15_000, label: 'secretary project' }
  );
  const section = `[data-secretary-id=${JSON.stringify(secretaryId)}]`;
  const conversation = await waitFor(
    async () => {
      const found = await frame(
        cdp,
        `
        const group = doc.querySelector('[data-enso="secretary-group"]');
        if (group && group.getAttribute('data-expanded') == null) group.querySelector('[data-enso="secretary-group-fold"]')?.click();
        const auth = await view.electronAPI.sourceAuthority.read();
        const conv = auth.conversations.find((c) => c.projectId === ${JSON.stringify(authority.projectId)} && c.kind === 'root' && c.lifecycle !== 'ended');
        if (conv) return { conversationId: conv.conversationId };
        const root = doc.querySelector(${JSON.stringify(section)});
        (root?.querySelector('[data-enso="secretary-action"][data-action="new"]') ?? root?.querySelector('[data-enso="secretary-open"]'))?.click();
        return null;
      `
      );
      return found?.conversationId ? found : null;
    },
    { timeout: 20_000, label: 'secretary conversation' }
  );
  const conversationId = conversation.conversationId;
  // 确认技能/工具会按设计释放秘书会话（下一轮装上新能力），所以每轮发消息前重新拉起
  const spawnAgent = async () => {
    const spawned = await frame(
      cdp,
      `return await view.electronAPI.agent.spawn({ sessionId: ${JSON.stringify(conversationId)}, providerId: 'pv-A', modelId: 'fake-model-1', cwd: ${JSON.stringify(authority.cwd)} });`
    );
    if (!spawned?.ok) throw new Error(`spawn ${JSON.stringify(spawned)}`);
  };
  await spawnAgent();

  // 第一轮：建出 v1 的 skill 与工具并确认，之后同名再提就是「更新」
  await prompt(
    cdp,
    conversationId,
    `先存两份 ${directive('tool', 'skill_propose', SKILL_V1)} ${directive('tool', 'tool_propose', TOOL_V1)}`
  );
  const firstRound = await waitFor(
    async () => {
      const list = await proposals(cdp, secretaryId);
      const pending = (list ?? []).filter((p) => p.status === 'pending');
      return pending.length >= 2 ? pending : null;
    },
    { timeout: 40_000, label: 'first-round proposals' }
  );
  for (const p of firstRound) {
    await frame(
      cdp,
      `return await view.electronAPI.secretary.resolveProposal(${JSON.stringify(p.id)}, 'confirm');`
    );
  }
  await waitFor(
    async () => {
      const list = await proposals(cdp, secretaryId);
      return list?.filter((p) => p.status === 'succeeded').length >= 2 ? list : null;
    },
    { timeout: 20_000, label: 'first-round saved' }
  );
  log(`v1 saved ${JSON.stringify(firstRound.map((p) => p.kind))}`);

  // 第二轮：同名更新 skill、同名更新工具、再新建一个 skill（不该出 diff）
  await waitFor(
    async () => {
      const idle = await frame(
        cdp,
        `return (await view.electronAPI.secretary.getState(${JSON.stringify(secretaryId)})) && true;`
      );
      return idle;
    },
    { label: 'state readable' }
  );
  await sleep(1_500);
  await spawnAgent();
  await prompt(
    cdp,
    conversationId,
    `更新一下 ${directive('call', 'skill_propose', SKILL_V2)} ${directive('call', 'tool_propose', TOOL_V2)} ${directive('call', 'skill_propose', SKILL_NEW)}`
  );
  const second = await waitFor(
    async () => {
      const list = await proposals(cdp, secretaryId);
      const pending = (list ?? []).filter((p) => p.status === 'pending');
      return pending.length >= 3 ? pending : null;
    },
    { timeout: 40_000, label: 'second-round proposals' }
  );
  log(`second round ${JSON.stringify(second)}`);

  const shots = [];
  const shoot = async (file, kind, name) => {
    const measure = await focusCard(cdp, kind, name);
    await sleep(400);
    await cdp.shot(file);
    shots.push(file);
    log(`shot ${file} ${JSON.stringify(measure)}`);
    return measure;
  };

  await openCards(cdp, conversationId);
  await shoot('/tmp/proposal-diff-desktop-skill.png', 'skill', 'deploy-check');
  await shoot('/tmp/proposal-diff-desktop-tool.png', 'tool', 'csv-sum');

  await setViewport(cdp, VIEWPORTS.phone);
  await sleep(1_500);
  await openCards(cdp, conversationId);
  const phoneSkill = await shoot('/tmp/proposal-diff-phone-skill.png', 'skill', 'deploy-check');
  const phoneTool = await shoot('/tmp/proposal-diff-phone-tool.png', 'tool', 'csv-sum');

  // 确认后回看：卡片折起，点「查看改动」还能展开
  const skillUpdate = second.find((p) => p.kind === 'skill' && p.name === 'deploy-check');
  await frame(
    cdp,
    `return await view.electronAPI.secretary.resolveProposal(${JSON.stringify(skillUpdate.id)}, 'confirm');`
  );
  const reopened = await waitFor(
    async () => {
      const found = await frame(
        cdp,
        `
        const card = [...doc.querySelectorAll('[data-enso="secretary-proposal"][data-kind="skill"]')]
          .find((el) => (el.textContent ?? '').includes('deploy-check') && el.querySelector('[data-enso="secretary-proposal-diff"]') && /技能已保存/.test(el.textContent ?? ''));
        if (!card) return null;
        const toggle = card.querySelector('[data-enso="secretary-proposal-diff-toggle"]');
        if (toggle.getAttribute('aria-expanded') === 'false') toggle.click();
        return card.querySelector('diffs-container') ? { saved: true } : null;
      `
      );
      return found?.saved ? found : null;
    },
    { timeout: 20_000, label: 'confirmed card re-opens diff' }
  );
  log(`confirmed card ${JSON.stringify(reopened)}`);
  await sleep(600);
  await shoot('/tmp/proposal-diff-phone-confirmed.png', 'skill', 'deploy-check');

  const overflow = [phoneSkill, phoneTool].filter(
    (m) => m.missing || m.pageOverflow > 0 || m.diffRight > m.viewport || m.cardRight > m.viewport
  );
  log(`RESULT ${overflow.length === 0 ? 'ok' : `overflow ${JSON.stringify(overflow)}`}`);
  log(`screenshots ${shots.join(' ')}`);
  cdp.close();
  clearTimeout(hardTimeout);
  if (KEEP) {
    log(`--keep: leaving ${OUT} and processes running`);
    return;
  }
  shutdown(overflow.length === 0 ? 0 : 1);
}

process.on('SIGINT', () => shutdown(130));
process.on('SIGTERM', () => shutdown(143));
main().catch((error) => {
  console.error(error);
  shutdown(1);
});
