/**
 * 写入插件目录的 enso-testing.mjs / enso-testing.d.mts。
 * 运行时零 npm 依赖（只用 node: 内置模块）。权限表、拒绝文案和拦截时限从宿主常量插进去，不手抄。
 */
import {
  PERMISSION_DENIED_PREFIX,
  PLUGIN_API_PERMISSIONS,
} from '@shared/extensionPlugins/apiPermissions';
import {
  BEFORE_AGENT_START_APPEND_MAX,
  INTERCEPT_TIMEOUT_MS,
  INTERCEPT_TOTAL_TIMEOUT_MS,
  PLUGIN_INTERCEPT_EVENTS,
} from '@shared/extensionPlugins/events';
import { MAX_TOOL_TIMEOUT_MS } from '@shared/extensionPlugins/manifest';

const permissionsJson = JSON.stringify(PLUGIN_API_PERMISSIONS);
const interceptEventsJson = JSON.stringify(PLUGIN_INTERCEPT_EVENTS);
const prefixJson = JSON.stringify(PERMISSION_DENIED_PREFIX);

export const PLUGIN_TESTING_SOURCE = `// 插件测试桩。只依赖 node: 内置模块，给 node --test 挂载 main.mjs 的 activate。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API_PERMISSIONS = ${permissionsJson};
const DENIED_PREFIX = ${prefixJson};
const INTERCEPT_EVENTS = ${interceptEventsJson};
const TIMEOUT_MS = ${INTERCEPT_TIMEOUT_MS};
const TOTAL_TIMEOUT_MS = ${INTERCEPT_TOTAL_TIMEOUT_MS};
const APPEND_MAX = ${BEFORE_AGENT_START_APPEND_MAX};
const MAX_TOOL_TIMEOUT_MS = ${MAX_TOOL_TIMEOUT_MS};
const TOOL = /^[a-z][a-z0-9_]*$/;
const LOCAL_ID = /^[a-z][a-z0-9-]{0,31}$/;
const NL = String.fromCharCode(10);
const mountedMeta = new WeakMap();

const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

function manifestError(path) {
  const where = path ? ' ' + path : '';
  return new Error(
    '无法读取插件清单' + where + '。请传 options.manifest，或用 options.dir 指向含 enso-plugin.json 的目录。'
  );
}

function loadRaw(options) {
  if (options.manifest !== undefined) {
    if (!isRecord(options.manifest)) {
      throw new Error(
        'options.manifest 必须是对象。也可以用 options.dir 指向含 enso-plugin.json 的目录。'
      );
    }
    return options.manifest;
  }
  let dir = options.dir;
  if (dir === undefined) dir = dirname(fileURLToPath(import.meta.url));
  else if (dir instanceof URL) dir = fileURLToPath(dir);
  else if (typeof dir !== 'string') {
    throw new Error('options.dir 必须是路径或 file URL。也可以传 options.manifest。');
  } else if (dir.startsWith('file:')) dir = fileURLToPath(dir);
  const path = join(dir, 'enso-plugin.json');
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw manifestError(path);
  }
  try {
    const raw = JSON.parse(text);
    if (!isRecord(raw)) throw new Error('not object');
    return raw;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('无法读取插件清单')) throw error;
    throw manifestError(path);
  }
}

function nameSet(list, key) {
  const set = new Set();
  if (!Array.isArray(list)) return set;
  for (const item of list) {
    if (isRecord(item) && typeof item[key] === 'string') set.add(item[key]);
  }
  return set;
}

function readDeclared(raw) {
  const contrib = isRecord(raw.contributes) ? raw.contributes : {};
  const dynamic = isRecord(contrib.dynamic) ? contrib.dynamic : {};
  const subs = [];
  if (Array.isArray(contrib.events)) {
    for (const item of contrib.events) {
      if (!isRecord(item) || typeof item.event !== 'string') continue;
      subs.push({
        event: item.event,
        mode: item.mode === 'intercept' ? 'intercept' : 'observe',
        tools: Array.isArray(item.tools) ? item.tools.filter((t) => typeof t === 'string') : undefined,
        failClosed: item.failClosed === true,
      });
    }
  }
  if (isRecord(contrib.sessionOpen)) {
    subs.push({ event: 'session_open', mode: 'observe', failClosed: false });
  }
  const permissions = Array.isArray(raw.permissions)
    ? raw.permissions.filter((p) => typeof p === 'string')
    : [];
  return {
    id: typeof raw.id === 'string' ? raw.id : undefined,
    name: typeof raw.name === 'string' && raw.name ? raw.name : undefined,
    permissions,
    subs,
    schedules: nameSet(contrib.schedules, 'id'),
    exports: nameSet(contrib.exports, 'name'),
    tools: nameSet(contrib.agentTools, 'name'),
    commands: nameSet(contrib.commands, 'id'),
    dynamicTools: Number.isInteger(dynamic.tools) && dynamic.tools > 0 ? dynamic.tools : 0,
    dynamicCommands:
      Number.isInteger(dynamic.commands) && dynamic.commands > 0 ? dynamic.commands : 0,
  };
}

function pluginToolName(pluginId, toolName) {
  return 'plugin_' + pluginId.replaceAll('.', '-') + '__' + toolName;
}

function quotaError(message) {
  return Object.assign(new Error(message), { code: 'QUOTA' });
}

function initialState(event, payload) {
  return {
    event,
    payload,
    result: event === 'input' ? { action: 'continue' } : {},
    done: false,
  };
}

function applyResult(state, raw) {
  if (state.done || !isRecord(raw)) return state;
  if (state.event === 'tool_call') {
    const result = { ...state.result };
    if (raw.block === true) {
      return {
        ...state,
        done: true,
        result: {
          ...result,
          block: true,
          ...(typeof raw.reason === 'string' ? { reason: raw.reason.slice(0, 2000) } : {}),
        },
      };
    }
    if (!isRecord(raw.input)) return state;
    return {
      ...state,
      payload: { ...state.payload, input: raw.input },
      result: { ...result, input: raw.input },
    };
  }
  if (state.event === 'tool_result') {
    const result = { ...state.result };
    const payload = { ...state.payload };
    if (typeof raw.content === 'string') {
      result.content = raw.content;
      payload.content = raw.content;
    }
    if (typeof raw.isError === 'boolean') {
      result.isError = raw.isError;
      payload.isError = raw.isError;
    }
    return { ...state, payload, result };
  }
  if (state.event === 'before_agent_start') {
    if (typeof raw.append !== 'string' || raw.append.length === 0) return state;
    const previous = state.result.append;
    const append = (previous ? previous + NL + NL + raw.append : raw.append).slice(0, APPEND_MAX);
    return { ...state, result: { append } };
  }
  if (raw.action === 'handled') return { ...state, done: true, result: { action: 'handled' } };
  if (raw.action === 'transform' && typeof raw.text === 'string') {
    return {
      ...state,
      payload: { ...state.payload, text: raw.text },
      result: { action: 'transform', text: raw.text },
    };
  }
  return state;
}

function failClosed(event, pluginName) {
  const reason = '插件 ' + pluginName + ' 未能完成检查，已按其策略拒绝';
  if (event === 'tool_call') return { block: true, reason };
  if (event === 'tool_result') return { content: reason, isError: true };
  if (event === 'before_agent_start') return {};
  return { action: 'handled' };
}

function interceptsTool(sub, payload) {
  if (!sub.tools) return true;
  if (typeof payload !== 'object' || payload === null) return true;
  const toolName = payload.toolName;
  return typeof toolName === 'string' ? sub.tools.includes(toolName) : true;
}

function withTimeout(work, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('intercept timeout')), ms);
  });
  return Promise.race([Promise.resolve().then(work), timeout]).finally(() => clearTimeout(timer));
}

async function runChain(infos, event, data, ctx, opts) {
  if (!INTERCEPT_EVENTS.includes(event)) {
    throw new Error(
      'fire() 只合并拦截事件 ' + INTERCEPT_EVENTS.join('、') + '，收到 ' + String(event)
    );
  }
  const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : TIMEOUT_MS;
  const totalMs = typeof opts.totalTimeoutMs === 'number' ? opts.totalTimeoutMs : TOTAL_TIMEOUT_MS;
  const deadline = Date.now() + totalMs;
  let state = initialState(event, data);
  const targets = infos
    .filter((info) =>
      info.subs.some(
        (sub) => sub.event === event && sub.mode === 'intercept' && interceptsTool(sub, data)
      )
    )
    .sort((a, b) => (a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0));
  for (const info of targets) {
    if (state.done) break;
    const sub = info.subs.find((item) => item.event === event && item.mode === 'intercept');
    const remaining = deadline - Date.now();
    try {
      if (remaining <= 0 || timeoutMs <= 0) throw new Error('intercept deadline');
      const handler = info.handlers.get(event);
      if (typeof handler !== 'function') continue;
      const value = await withTimeout(
        () => handler(state.payload, ctx),
        Math.min(timeoutMs, remaining)
      );
      state = applyResult(state, value);
    } catch {
      if (sub && sub.failClosed) return failClosed(event, info.name);
    }
  }
  return state.result;
}

export async function mountMain(activate, options = {}) {
  const raw = loadRaw(options);
  const declared = readDeclared(raw);
  const permissions = declared.permissions;
  const pluginId = options.pluginId ?? declared.id ?? 'test.plugin';
  const name = declared.name ?? pluginId;
  const calls = [];
  const logs = [];
  const host = options.host ?? {};
  const tools = new Map();
  const commands = new Map();
  const events = new Map();
  const schedules = new Map();
  const methods = new Map();
  const exportsMap = new Map();
  const triggers = new Map();
  const turnEndListeners = new Set();
  let dynamicToolCount = 0;
  let dynamicCommandCount = 0;

  const deny = (hostApi, arg) => {
    const required =
      hostApi === 'session.list' && isRecord(arg) && arg.scope === 'all'
        ? ['session.readAll']
        : API_PERMISSIONS[hostApi] || [];
    if (required.length === 0 || required.some((p) => permissions.includes(p))) return null;
    return Object.assign(new Error(DENIED_PREFIX + required[0]), { code: 'PERMISSION_DENIED' });
  };

  const defaults = (hostApi) => {
    if (hostApi === 'session.list') return { current: 'test-session', sessions: [] };
    if (hostApi === 'claims.list' || hostApi === 'threads.list' || hostApi === 'mcp.tools') return [];
    if (hostApi === 'ui.notify') return { status: 'sent' };
    if (hostApi === 'config.get') return options.config ?? {};
    return undefined;
  };

  const call = (publicName, hostApi, args) => {
    const error = deny(hostApi, args[0]);
    if (error) return Promise.reject(error);
    calls.push({ api: publicName, args: args.slice() });
    const fn = host[publicName];
    try {
      const value = typeof fn === 'function' ? fn(...args) : defaults(hostApi);
      return Promise.resolve(value);
    } catch (caught) {
      return Promise.reject(caught);
    }
  };

  const register = (map, key, handler) => {
    map.set(key, handler);
    return () => {
      if (map.get(key) === handler) map.delete(key);
    };
  };

  const ctxOr = (ctx) => ctx ?? { sessionId: 'test-session', progress };
  function progress(text) {
    return call('tool.progress', 'tool.progress', [text]);
  }

  const invoke = async (map, kind, key, args) => {
    const handler = map.get(key);
    if (typeof handler !== 'function') throw new Error('未注册: ' + kind + ' ' + key);
    return await handler(...args);
  };

  function validateTool(toolName, meta) {
    if (!isRecord(meta)) throw new TypeError('工具 ' + toolName + ' 需要 meta');
    if (
      typeof meta.description !== 'string' ||
      !meta.description.trim() ||
      meta.description.length > 1024
    )
      throw new TypeError('工具 ' + toolName + ' 的 description 不合法');
    if (!isRecord(meta.parameters) || meta.parameters.type !== 'object')
      throw new TypeError('工具 ' + toolName + ' 的 parameters 必须是 type=object');
    const timeoutMs = meta.timeoutMs;
    if (
      timeoutMs !== undefined &&
      !(
        typeof timeoutMs === 'number' &&
        Number.isInteger(timeoutMs) &&
        timeoutMs >= 1000 &&
        timeoutMs <= MAX_TOOL_TIMEOUT_MS
      )
    )
      throw new TypeError('工具 ' + toolName + ' 的 timeoutMs 不合法');
    if (
      !TOOL.test(toolName) ||
      toolName.includes('__') ||
      pluginToolName(pluginId, toolName).length > 64
    )
      throw new TypeError('工具名不合法：' + toolName);
  }

  function validateCommand(id, meta) {
    if (
      !isRecord(meta) ||
      typeof meta.title !== 'string' ||
      !meta.title.trim() ||
      meta.title.length > 60
    )
      throw new TypeError('命令 ' + id + ' 需要 title');
    if (!LOCAL_ID.test(id)) throw new TypeError('命令 id 不合法：' + id);
  }

  function registerTool(toolName, handler, meta) {
    if (typeof toolName !== 'string' || typeof handler !== 'function')
      throw new TypeError('tool 注册参数不合法');
    if (declared.tools.has(toolName)) return register(tools, toolName, handler);
    if (declared.dynamicTools <= 0) throw new TypeError('清单没有动态工具配额');
    validateTool(toolName, meta);
    if (dynamicToolCount >= declared.dynamicTools)
      return Promise.reject(quotaError('动态工具已达上限'));
    dynamicToolCount += 1;
    const dispose = register(tools, toolName, handler);
    return Promise.resolve(() => {
      dispose();
      dynamicToolCount -= 1;
    });
  }

  function registerCommand(id, handler, meta) {
    if (typeof id !== 'string' || typeof handler !== 'function')
      throw new TypeError('command 注册参数不合法');
    if (declared.commands.has(id)) return register(commands, id, handler);
    if (declared.dynamicCommands <= 0) throw new TypeError('清单没有动态命令配额');
    validateCommand(id, meta);
    if (dynamicCommandCount >= declared.dynamicCommands)
      return Promise.reject(quotaError('动态命令已达上限'));
    dynamicCommandCount += 1;
    const dispose = register(commands, id, handler);
    return Promise.resolve(() => {
      dispose();
      dynamicCommandCount -= 1;
    });
  }

  const info = { pluginId, name, subs: declared.subs, handlers: events };

  const enso = {
    pluginId,
    dataDir: options.dataDir ?? '.',
    tools: { register: registerTool },
    commands: { register: registerCommand },
    triggers: { register: (symbol, handler) => register(triggers, symbol, handler) },
    renderer: { handle: (method, handler) => register(methods, method, handler) },
    events: {
      on: (event, handler) => {
        if (typeof event !== 'string' || typeof handler !== 'function')
          throw new TypeError('event 注册参数不合法');
        if (!declared.subs.some((sub) => sub.event === event))
          throw new TypeError('清单未声明事件 ' + event);
        return register(events, event, handler);
      },
    },
    schedules: {
      register: (id, handler) => {
        if (typeof id !== 'string' || typeof handler !== 'function')
          throw new TypeError('schedule 注册参数不合法');
        if (!declared.schedules.has(id)) throw new TypeError('清单未声明定时任务 ' + id);
        return register(schedules, id, handler);
      },
    },
    exports: {
      handle: (exportName, handler) => {
        if (typeof exportName !== 'string' || typeof handler !== 'function')
          throw new TypeError('export 注册参数不合法');
        if (!declared.exports.has(exportName)) throw new TypeError('清单未声明导出 ' + exportName);
        return register(exportsMap, exportName, handler);
      },
    },
    plugins: { call: (...args) => call('plugins.call', 'plugin.call', args) },
    artifacts: { write: (...args) => call('artifacts.write', 'artifact.write', args) },
    session: {
      inject: (...args) => call('session.inject', 'session.inject', args),
      abort: (...args) => call('session.abort', 'session.abort', args),
      answerAsk: (...args) => call('session.answerAsk', 'session.answerAsk', args),
      list: (...args) => call('session.list', 'session.list', args),
      status: (...args) => call('session.status', 'session.status', args),
      focus: (...args) => call('session.focus', 'session.focus', args),
      focusSubagent: (...args) => call('session.focusSubagent', 'session.focusSubagent', args),
      openChildRun: (...args) => call('session.openChildRun', 'session.openChildRun', args),
      create: (...args) => call('session.create', 'session.create', args),
      onTurnEnd: (listener) => {
        if (typeof listener !== 'function') throw new TypeError('onTurnEnd 需要函数');
        const error = deny('session.watchTurnEnd');
        if (error) {
          logs.push({ level: 'error', args: ['session.onTurnEnd 订阅失败：', error] });
          return () => {};
        }
        calls.push({ api: 'session.onTurnEnd', args: [] });
        const entry = (event) => listener(event);
        turnEndListeners.add(entry);
        return () => turnEndListeners.delete(entry);
      },
      setBadges: (...args) => call('session.setBadges', 'session.setBadges', args),
      getMetadata: (...args) => call('session.getMetadata', 'session.getMetadata', args),
      setMetadata: (...args) => call('session.setMetadata', 'session.setMetadata', args),
      listMetadata: (...args) => call('session.listMetadata', 'session.listMetadata', args),
    },
    claims: {
      claim: (...args) => call('claims.claim', 'claims.claim', args),
      renew: (...args) => call('claims.renew', 'claims.renew', args),
      release: (...args) => call('claims.release', 'claims.release', args),
      list: (...args) => call('claims.list', 'claims.list', args),
    },
    threads: {
      open: (...args) => call('threads.open', 'threads.open', args),
      bindPr: (...args) => call('threads.bindPr', 'threads.bindPr', args),
      routePrEvent: (...args) => call('threads.routePrEvent', 'threads.routePrEvent', args),
      list: (...args) => call('threads.list', 'threads.list', args),
    },
    host: { capabilities: (...args) => call('host.capabilities', 'host.capabilities', args) },
    contact: {
      register: (channelId, impl) => {
        if (typeof channelId !== 'string' || !isRecord(impl))
          throw new TypeError('contact.register 参数不合法');
        if (typeof impl.sendText !== 'function') throw new TypeError('渠道需要 sendText');
        if (impl.typing !== undefined && typeof impl.typing !== 'function')
          throw new TypeError('typing 必须是函数');
        for (const key of ['sendImage', 'sendFile']) {
          if (impl[key] !== undefined && typeof impl[key] !== 'function')
            throw new TypeError(key + ' 必须是函数');
        }
        return call('contact.register', 'contact.register', [channelId, impl]).then(() => () => {});
      },
      inbound: (...args) => call('contact.inbound', 'contact.inbound', args),
      setStatus: (...args) => call('contact.setStatus', 'contact.setStatus', args),
    },
    agent: { run: (...args) => call('agent.run', 'agent.run', args) },
    fs: {
      readText: (...args) => call('fs.readText', 'fs.readText', args),
      writeText: (...args) => call('fs.writeText', 'fs.writeText', args),
    },
    net: { fetch: (...args) => call('net.fetch', 'net.fetch', args) },
    ui: {
      notify: (...args) => call('ui.notify', 'ui.notify', args),
      emit: (...args) => call('ui.emit', 'ui.viewEvent', args),
      view: {
        emit: (...args) => call('ui.view.emit', 'ui.viewEvent', args),
        emitToSession: (...args) => call('ui.view.emitToSession', 'ui.viewEvent', args),
        open: (...args) => call('ui.view.open', 'ui.viewOpen', args),
        close: (...args) => call('ui.view.close', 'ui.viewClose', args),
      },
      clipboard: { writeText: (...args) => call('ui.clipboard.writeText', 'ui.clipboard', args) },
      status: { update: (...args) => call('ui.status.update', 'ui.statusUpdate', args) },
      openExternal: (...args) => call('ui.openExternal', 'ui.openExternal', args),
    },
    composer: {
      readDraft: (...args) => call('composer.readDraft', 'composer.readDraft', args),
      insertText: (...args) => call('composer.insertText', 'composer.insertText', args),
      replaceDraft: (...args) => call('composer.replaceDraft', 'composer.replaceDraft', args),
    },
    config: {
      get: (...args) => call('config.get', 'config.get', args),
      set: (...args) => call('config.set', 'config.set', args),
    },
    mcp: {
      tools: (...args) => call('mcp.tools', 'mcp.tools', args),
      call: (...args) => call('mcp.call', 'mcp.call', args),
    },
  };

  await activate(enso);

  const mounted = {
    enso,
    calls,
    logs,
    tool: (toolName, args, ctx) => invoke(tools, 'tool', toolName, [args, ctxOr(ctx)]),
    command: (id, ctx) => invoke(commands, 'command', id, [ctxOr(ctx)]),
    fire: (event, data, ctx, opts) => {
      const intercepts =
        INTERCEPT_EVENTS.includes(event) &&
        declared.subs.some((sub) => sub.event === event && sub.mode === 'intercept');
      if (intercepts)
        return runChain([info], event, data, ctxOr(ctx), opts ?? {});
      return invoke(events, 'event', event, [data, ctxOr(ctx)]);
    },
    schedule: (id) => invoke(schedules, 'schedule', id, [ctxOr()]),
    method: (method, args, ctx) => invoke(methods, 'method', method, [args, ctxOr(ctx)]),
    exported: (exportName, args, ctx) =>
      invoke(exportsMap, 'export', exportName, [args, ctxOr(ctx)]),
    turnEnd: async (sessionId) => {
      for (const listener of [...turnEndListeners]) await listener({ sessionId });
    },
  };
  mountedMeta.set(mounted, info);
  return mounted;
}

export async function fire(mounts, event, data, ctx, opts) {
  const infos = [];
  for (const mounted of mounts) {
    const meta = mountedMeta.get(mounted);
    if (!meta) throw new Error('fire() 需要 mountMain 返回的对象');
    infos.push(meta);
  }
  return runChain(infos, event, data, ctx ?? { sessionId: 'test-session' }, opts ?? {});
}
`;

export const PLUGIN_TESTING_TYPES = `import type { EnsoCallContext, EnsoHostApi, EnsoMain, PluginEventName } from 'enso-plugin';

export interface TestingEnso extends EnsoMain {
  session: EnsoMain['session'] & {
    focusSubagent: EnsoHostApi['session.focusSubagent'];
    openChildRun: EnsoHostApi['session.openChildRun'];
  };
}

export interface TestingCall {
  api: string;
  args: unknown[];
}

export interface TestingLog {
  level: 'error';
  args: unknown[];
}

export interface FireOptions {
  timeoutMs?: number;
  totalTimeoutMs?: number;
}

export interface Mounted {
  enso: TestingEnso;
  calls: TestingCall[];
  /** 夹具记下的宿主日志。没权限的 session.onTurnEnd 记成 error。 */
  logs: TestingLog[];
  tool(name: string, args: unknown, ctx?: Partial<EnsoCallContext>): Promise<unknown>;
  command(id: string, ctx?: Partial<EnsoCallContext>): Promise<unknown>;
  fire(
    event: PluginEventName | string,
    data: unknown,
    ctx?: Partial<EnsoCallContext>,
    opts?: FireOptions
  ): Promise<unknown>;
  schedule(id: string): Promise<unknown>;
  method(name: string, args: unknown, ctx?: Partial<EnsoCallContext>): Promise<unknown>;
  exported(name: string, args: unknown, ctx?: Partial<EnsoCallContext>): Promise<unknown>;
  turnEnd(sessionId: string): Promise<void>;
}

export interface MountOptions {
  /** 清单对象。有它就不读磁盘。 */
  manifest?: object;
  /** 含 enso-plugin.json 的目录。可以是路径、file: 字符串或 URL 对象。缺省是 enso-testing.mjs 所在目录。 */
  dir?: string | URL;
  config?: Record<string, unknown>;
  /** 按公开名字覆盖宿主调用的返回值，例如 host['ui.status.update']。 */
  host?: { [api: string]: any };
  pluginId?: string;
  dataDir?: string;
}

export function mountMain(
  activate: (enso: TestingEnso) => unknown,
  options?: MountOptions
): Promise<Mounted>;

export function fire(
  mounts: readonly Mounted[],
  event: string,
  data: unknown,
  ctx?: Partial<EnsoCallContext>,
  opts?: FireOptions
): Promise<unknown>;
`;
